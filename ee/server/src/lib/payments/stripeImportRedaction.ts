/**
 * What of the import state may reach the browser. Server only.
 *
 * Mandate ids, setup intent ids and bank / card fingerprints stay here. The
 * classifier compares mandate ids for equality, so they are replaced by one-way
 * tokens: browser and server reach the same verdict without the ids leaving.
 */
import { createHash } from 'node:crypto';
import type { AlgaState, StripeCustomerSnapshot } from './stripeImportClassifier';

const mandateToken = (mandateId: string) => `mdt_${createHash('sha256').update(mandateId).digest('hex').slice(0, 24)}`;

/** Only the keys the rules read; other Stripe metadata is none of the screen's business. */
const ownershipMetadata = (metadata: Record<string, string>): Record<string, string> => Object.fromEntries(
  ['tenant_id', 'client_id', 'billing_profile_id', 'stripe_account_id'].flatMap((key) => (metadata[key] !== undefined ? [[key, metadata[key]]] : [])),
);

export function redactCustomer(customer: StripeCustomerSnapshot): StripeCustomerSnapshot {
  return {
    ...customer,
    metadata: ownershipMetadata(customer.metadata),
    paymentMethods: customer.paymentMethods.map((method) => ({
      ...method,
      metadata: ownershipMetadata(method.metadata),
      ...(method.card ? { card: { ...method.card, fingerprint: null } } : {}),
      ...(method.bank ? { bank: {
        ...method.bank,
        fingerprint: null,
        evidence: {
          ...method.bank.evidence,
          setupIntentId: null,
          authorization: method.bank.evidence.authorization
            ? { ...method.bank.evidence.authorization, mandateId: mandateToken(method.bank.evidence.authorization.mandateId), acceptedAt: 0 }
            : null,
        },
      } } : {}),
    })),
  };
}

export function redactAlgaState(alga: AlgaState): AlgaState {
  return {
    ...alga,
    paymentMethods: alga.paymentMethods.map((method) => ({
      ...method,
      paymentMethodId: '',
      mandateId: method.mandateId ? mandateToken(method.mandateId) : method.mandateId,
    })),
  };
}
