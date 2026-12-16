/**
 * Seam for the acceptance-request email (plan 2026-11-09-asset-checkout-parity, S33 / F040).
 *
 * Sending needs the server's template pipeline (`sendEventEmail`), which packages cannot import. The
 * server registers the sender when it registers the asset email subscriber; the MSP Resend action
 * (packages/assets) calls it through here. The raw link token never crosses this seam: the sender
 * issues the link and emails it in one step and reports only whether mail went out.
 */
import type { Checkout } from '@alga-psa/types';

export type CheckoutAcceptanceEmailOutcome =
  | { sent: true; checkout: Checkout; requestId: string; linkExpiresAt: string }
  /** `reason` is an AssetCheckoutError code when the resend itself was refused, else a short skip label. */
  | { sent: false; reason: string };

export type CheckoutAcceptanceEmailSender = (
  tenant: string,
  checkoutId: string,
  actorUserId: string | null,
) => Promise<CheckoutAcceptanceEmailOutcome>;

// Next.js can bundle the subscriber and the actions separately, so share through globalThis.
const key = Symbol.for('alga.checkoutAcceptanceEmailSender');
const registry = globalThis as unknown as Record<symbol, CheckoutAcceptanceEmailSender | undefined>;

export function registerCheckoutAcceptanceEmailSender(sender?: CheckoutAcceptanceEmailSender): void {
  registry[key] = sender;
}

export function getCheckoutAcceptanceEmailSender(): CheckoutAcceptanceEmailSender | undefined {
  return registry[key];
}

/**
 * Durable receipt enqueue (S33 F036). The MSP "Mark accepted" action lives in a package and cannot import the
 * server's job runner, so the server registers an enqueuer here; the action calls it after the decision commits.
 */
export type CheckoutAcceptanceReceiptEnqueuer = (tenant: string, decisionId: string) => Promise<void>;

const receiptKey = Symbol.for('alga.checkoutAcceptanceReceiptEnqueuer');
const receiptRegistry = globalThis as unknown as Record<symbol, CheckoutAcceptanceReceiptEnqueuer | undefined>;

export function registerCheckoutAcceptanceReceiptEnqueuer(enqueuer?: CheckoutAcceptanceReceiptEnqueuer): void {
  receiptRegistry[receiptKey] = enqueuer;
}

export function getCheckoutAcceptanceReceiptEnqueuer(): CheckoutAcceptanceReceiptEnqueuer | undefined {
  return receiptRegistry[receiptKey];
}
