import type { Knex } from 'knex';
import type { IPaymentWebhookEvent } from 'server/src/interfaces/payment.interfaces';

export const AUTOPAY_HISTORY_READ = 'psa.autopay.history_read';

/** Commit a receipt before a provider read that can change collection ownership. */
export function reserveStripeObservation(
  rows: Knex.QueryBuilder<IPaymentWebhookEvent>,
  event: { provider_type: 'stripe'; external_event_id: string; event_type: string },
  owner: { tenant: string; invoice_id: string },
  data: Record<string, unknown>,
) {
  return rows.insert({
    ...event, ...owner, event_data: data, processed: false, processing_status: 'processing',
  });
}
