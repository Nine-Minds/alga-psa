/**
 * Co-managed payment-event handlers for the registry in ./paymentEventRegistry.
 *
 * Admission order (cheapest first), so an ordinary PSA tenant's webhook cannot fail because the
 * co-managed tables are missing:
 *   - `claims` reads only the event payload;
 *   - the co-managed handler is admitted by configuration (price id set) and the kill switch;
 *   - the base-Pro sponsor handler is additionally admitted by the capability gate
 *     (`admits`: an entitlement row, since co-managed carries no release flag). Configuration is
 *     still checked first, so with no co-managed offer configured — and under the kill switch —
 *     zero co-managed queries are issued. With an offer configured every sponsor-sync event costs
 *     the gate's own eligibility read, cached per tenant and failing closed if the tables are
 *     absent, before an unentitled tenant is dropped.
 */
import type Stripe from 'stripe';
import type { Knex } from 'knex';
import { admits, forcedValue, serves } from '@alga-psa/core/capability';
import logger from '@alga-psa/core/logger';
import { recordCoManagedPaymentFailure } from '@alga-psa/licensing';
import { tenantDb } from '@alga-psa/db';
import { CO_MANAGED_SUBSCRIPTION_KIND, recognizesPrice, type RecognizedPrices } from './coManagedSubscription';
import type { PaymentEventHandler } from './paymentEventRegistry';
import { INDEPENDENT_UPGRADE_SOURCE } from './coManagedUpgradeSource';

export interface CoManagedPaymentDeps {
  /** RECOGNITION set from the catalog (every price ever bound, retired included), as last loaded.
   * Synchronous because `claims` is pure; refreshed by `refreshRecognition` before admission. The
   * `subscription_kind` metadata marker is the primary claim, the price set is defence in depth. */
  recognizedPrices(): RecognizedPrices | undefined;
  /** Reload the recognition set and report whether any co-managed offer is configured at all.
   * Absent configuration means the whole co-managed purchase path is inert. */
  refreshRecognition(): Promise<boolean>;
  sync(tenantId: string, subscriptionId: string, db: Knex): Promise<void>;
  finalizeCheckout(session: Stripe.Checkout.Session, tenantId: string, db: Knex): Promise<void>;
  /** Independent-upgrade (L8b) reconciliation; resolved lazily so no Stripe client exists until needed.
   * Returns true when the event belonged to an authorised independent purchase and was applied. */
  upgradePayment?(event: Stripe.Event, tenantId: string, db: Knex): Promise<boolean>;
}

const UPGRADE_EVENTS = new Set(['checkout.session.completed', 'checkout.session.async_payment_succeeded',
  'checkout.session.async_payment_failed', 'checkout.session.expired', 'customer.subscription.created',
  'customer.subscription.updated', 'customer.subscription.deleted', 'invoice.paid', 'invoice.payment_failed']);

/** Pure payload test: ownership is proved by our own metadata marker, never by customer email. */
export function isCoManagedUpgradePaymentEvent(event: Stripe.Event): boolean {
  if (!UPGRADE_EVENTS.has(event.type)) return false;
  const object = event.data.object as any;
  const details = event.type.startsWith('invoice.') ? (object.subscription_details ?? object.parent?.subscription_details) : object;
  return details?.metadata?.source === INDEPENDENT_UPGRADE_SOURCE && Boolean(details?.metadata?.tenant_id);
}

const SUBSCRIPTION_EVENTS = new Set(['customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted']);
const INVOICE_EVENTS = new Set(['invoice.paid', 'invoice.payment_failed']);
const SPONSOR_SYNC_EVENTS = new Set([...SUBSCRIPTION_EVENTS, ...INVOICE_EVENTS, 'checkout.session.completed']);

function invoiceSubscriptionId(invoice: any): string | undefined {
  const reference = invoice.subscription ?? invoice.parent?.subscription_details?.subscription;
  return typeof reference === 'string' ? reference : reference?.id;
}

/** Pure payload test: is this event about the dedicated co-managed seat pool? */
export function isCoManagedPaymentEvent(event: Stripe.Event, prices?: RecognizedPrices): boolean {
  const object = event.data.object as any;
  if (SUBSCRIPTION_EVENTS.has(event.type)) {
    return object.metadata?.subscription_kind === CO_MANAGED_SUBSCRIPTION_KIND ||
      Boolean(prices && object.items?.data?.some((item: any) => recognizesPrice(prices, item.price?.id)));
  }
  if (['checkout.session.completed','checkout.session.expired','checkout.session.async_payment_failed','checkout.session.async_payment_succeeded'].includes(event.type)) {
    return object.metadata?.subscription_kind === CO_MANAGED_SUBSCRIPTION_KIND;
  }
  if (INVOICE_EVENTS.has(event.type)) {
    const details = object.subscription_details ?? object.parent?.subscription_details;
    return details?.metadata?.subscription_kind === CO_MANAGED_SUBSCRIPTION_KIND ||
      Boolean(prices && object.lines?.data?.some((line: any) => recognizesPrice(prices, line.price?.id) ||
        recognizesPrice(prices, line.pricing?.price_details?.price)));
  }
  return false;
}

function killSwitchOpen(): boolean {
  const state = forcedValue(process.env.FORCE_CAPABILITIES, 'co-managed');
  return state !== 'off' && state !== 'malformed';
}

/** Default reconciliation: loaded and constructed only when an admitted upgrade event arrives. */
async function defaultUpgradePayment(event: Stripe.Event, tenantId: string, db: Knex): Promise<boolean> {
  const { handleCoManagedUpgradePaymentEvent, independentCheckoutStripeContext } = await import('./coManagedUpgradeCheckout');
  const { stripe } = await independentCheckoutStripeContext();
  return handleCoManagedUpgradePaymentEvent(db, stripe, tenantId, event);
}

export function createCoManagedPaymentHandlers(deps: CoManagedPaymentDeps): PaymentEventHandler[] {
  const upgradePayment = deps.upgradePayment ?? defaultUpgradePayment;
  return [
    {
      // Route upgrade-marked events before hosted seat handlers can look up catalog prices.
      // The paying customer participates via `serves`, independently of sponsor admission.
      name: 'co-managed-independent-upgrade',
      claims: (event) => isCoManagedUpgradePaymentEvent(event),
      admits: async ({ tenantId }) => killSwitchOpen() && (await serves('co-managed', tenantId)).served,
      consumeWhenClosed: true,
      async handle({ event, tenantId, knex }) {
        const object = event.data.object as any;
        const meta = (object.metadata ?? object.subscription_details?.metadata ?? object.parent?.subscription_details?.metadata) as Record<string, string> | undefined;
        // The event's own tenant claim must match the webhook-resolved tenant.
        if (meta?.tenant_id !== tenantId) {
          logger.warn('[StripeService] Independent-upgrade event tenant mismatch; consumed without action', {
            eventId: event.id, eventType: event.type });
          return 'consumed';
        }
        await upgradePayment(event, tenantId, knex);
        return 'consumed';
      },
    },
    {
      name: 'co-managed-subscription',
      claims: (event) => isCoManagedPaymentEvent(event, deps.recognizedPrices()),
      // Configuration and kill switch only: the event itself proves the tenant participates, and an
      // existing pool keeps being reconciled without asking the gate about eligibility at all.
      admits: async ({ event }) => {
        const configured = await deps.refreshRecognition();
        const object = event.data.object as any;
        const metadata = object.subscription_details?.metadata ?? object.parent?.subscription_details?.metadata ?? object.metadata;
        return configured && (killSwitchOpen() || Boolean(metadata?.seat_trial_id));
      },
      // Never let a co-managed event fall through to the MSP's own seat handlers.
      consumeWhenClosed: true,
      async handle({ event, tenantId, knex }) {
        const object = event.data.object as any;
        if (['checkout.session.expired', 'checkout.session.async_payment_failed'].includes(event.type)) {
          if (object.metadata?.seat_trial_id && object.metadata?.tenant_id === tenantId && object.metadata?.operation_id) {
            const { releaseTrialPurchase } = await import('../co-managed/seatTrialConversion');
            await releaseTrialPurchase(knex, tenantId, object.metadata.operation_id, 'failed', object.metadata.seat_trial_id);
          }
        } else if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
          await deps.finalizeCheckout(object as Stripe.Checkout.Session, tenantId, knex);
        } else if (SUBSCRIPTION_EVENTS.has(event.type)) {
          await deps.sync(tenantId, object.id, knex);
        } else {
          const subscriptionId = invoiceSubscriptionId(object);
          if (subscriptionId) {
            if (event.type === 'invoice.payment_failed') await recordCoManagedPaymentFailure(knex, tenantId);
            await deps.sync(tenantId, subscriptionId, knex);
          }
        }
        return 'consumed';
      },
    },
    {
      // Base Pro renewal or cancellation also moves sponsored capacity. Runs only for tenants the
      // capability admits; the MSP's own handler still processes the event afterwards.
      name: 'co-managed-sponsor-base',
      claims: (event) => SPONSOR_SYNC_EVENTS.has(event.type),
      admits: async ({ tenantId }) => await deps.refreshRecognition() && (await admits('co-managed', tenantId)).admitted,
      consumeWhenClosed: false,
      async handle({ tenantId, knex }) {
        try {
          const entitlement = await tenantDb(knex, tenantId).table('co_managed_entitlements').first('source', 'source_reference');
          if (entitlement?.source === 'hosted') await deps.sync(tenantId, entitlement.source_reference, knex);
        } catch (error) {
          // Best effort: the MSP's own billing event must still be processed. Reconciliation is
          // idempotent and also runs on the next co-managed event.
          logger.error('[StripeService] Base-subscription co-managed sync failed', error);
        }
        return 'continue';
      },
    },
  ];
}
