import type { Knex } from 'knex';
import type { IPaymentWebhookEvent } from 'server/src/interfaces/payment.interfaces';

export const AUTOPAY_HISTORY_READ = 'psa.autopay.history_read';

// Retain the persisted Checkout key so existing pre-contact receipts are recoverable.
export const STRIPE_OBSERVATION_BEFORE_PROVIDER = 'checkout_expiration_before_provider';
export const STRIPE_OBSERVATION_REPEATABLE_READ = 'stripe_observation_repeatable_read';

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

export function startStripeObservation(rows: ObservationRows, db: Knex, mode?: 'repeatable-read') {
  // Only the receipt owner may call this transition. A repeatable read can
  // be restarted from scratch before it begins accepting provider evidence.
  const eventData = mode === 'repeatable-read'
    ? db.raw('(event_data - ?::text) || jsonb_build_object(?::text, true)', [
      STRIPE_OBSERVATION_BEFORE_PROVIDER, STRIPE_OBSERVATION_REPEATABLE_READ,
    ])
    : db.raw('event_data - ?::text', [STRIPE_OBSERVATION_BEFORE_PROVIDER]);
  return unstartedStripeObservations(rows.clone()).update({ event_data: eventData });
}

export function beginStripeObservationEvidence(rows: ObservationRows, db: Knex) {
  // Persist the uncertainty fence before handling a candidate. An empty row
  // after a failed evidence write can no longer be reclaimed by a fresh read.
  return rows.clone().whereRaw("event_data->>? = 'true'", [STRIPE_OBSERVATION_REPEATABLE_READ])
    .update({ event_data: db.raw('event_data - ?::text', [STRIPE_OBSERVATION_REPEATABLE_READ]) });
}

export async function retainFailedStripeObservation(
  rows: ObservationRows, holdOwner: () => Promise<number>,
) {
  // Do this under the live reader lock. If the receipt store rejects even a
  // status-only update, the reservation owner must independently block reuse.
  try {
    if (await rows.clone().update({ processing_status: 'failed' }) !== 1) {
      throw new Error('Stripe observation receipt no longer exists');
    }
  } catch (error) {
    if (await holdOwner() === 1) return;
    throw new Error('Stripe observation uncertainty could not be retained', { cause: error });
  }
}

export function lockAbandonedStripeObservations(rows: ObservationRows, trx: Knex.Transaction) {
  return rows.clone().transacting(trx).forUpdate().skipLocked().pluck<string[]>('event_id');
}

/** The caller supplies its exact owner scope and excludes rows carrying observations. */
export async function reclaimAbandonedStripeObservations(
  rows: ObservationRows, trx: Knex.Transaction, mode?: 'repeatable-read',
) {
  const pending = rows.clone().where({ processed: false, processing_status: 'processing' })
    .where((phase) => {
      unstartedStripeObservations(phase);
      if (mode === 'repeatable-read') {
        phase.orWhereRaw("event_data->>? = 'true'", [STRIPE_OBSERVATION_REPEATABLE_READ]);
      }
    });
  const abandoned = await lockAbandonedStripeObservations(pending, trx);
  if (abandoned.length) await pending.whereIn('event_id', abandoned).transacting(trx).delete();
}
