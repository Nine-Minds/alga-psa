import type { Knex } from 'knex';
import type { IPaymentWebhookEvent } from 'server/src/interfaces/payment.interfaces';

export const AUTOPAY_HISTORY_READ = 'psa.autopay.history_read';

// Retain the persisted Checkout key so existing pre-contact receipts are recoverable.
export const STRIPE_OBSERVATION_BEFORE_PROVIDER = 'checkout_expiration_before_provider';

type ObservationRows = Knex.QueryBuilder<IPaymentWebhookEvent>;

export function reserveStripeObservation(
  rows: ObservationRows,
  event: { provider_type: 'stripe'; external_event_id: string; event_type: string },
  owner: { tenant: string; invoice_id: string },
  data: Record<string, unknown>,
  beforeProvider: boolean,
) {
  return rows.insert({
    ...event, ...owner,
    event_data: beforeProvider ? { ...data, [STRIPE_OBSERVATION_BEFORE_PROVIDER]: true } : data,
    processed: false, processing_status: 'processing',
  });
}

export function unstartedStripeObservations(rows: ObservationRows) {
  return rows.whereRaw('event_data->>? = \'true\'', [STRIPE_OBSERVATION_BEFORE_PROVIDER]);
}

export function lockStripeObservation(rows: ObservationRows, trx: Knex.Transaction, beforeProvider: boolean) {
  // A provider reader commits the phase change (and may journal pages) on a
  // separate connection. KEY SHARE permits those writes and excludes reclamation.
  const receipt = rows.clone().transacting(trx);
  return (beforeProvider ? receipt.forKeyShare() : receipt.forUpdate()).first('event_id');
}

export function startStripeObservation(rows: ObservationRows, db: Knex) {
  // Commit before any provider I/O. Lost acknowledgement also leaves the read
  // ambiguous. Only a reader holding the receipt lock may call this transition.
  return unstartedStripeObservations(rows.clone()).update({
    event_data: db.raw('event_data - ?::text', [STRIPE_OBSERVATION_BEFORE_PROVIDER]),
  });
}

export function lockAbandonedStripeObservations(rows: ObservationRows, trx: Knex.Transaction) {
  return rows.clone().transacting(trx).forUpdate().skipLocked().pluck<string[]>('event_id');
}

/** The caller supplies its exact owner scope and excludes rows carrying observations. */
export async function reclaimUnstartedStripeObservations(rows: ObservationRows, trx: Knex.Transaction) {
  const pending = unstartedStripeObservations(rows.clone()).where({ processed: false, processing_status: 'processing' });
  const abandoned = await lockAbandonedStripeObservations(pending, trx);
  if (abandoned.length) await pending.whereIn('event_id', abandoned).transacting(trx).delete();
}
