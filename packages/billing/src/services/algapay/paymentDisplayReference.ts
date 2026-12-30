import { createHash } from 'node:crypto';

/** A display-only reference derived from the same settlement identity in both staff views. */
export function algaPayPaymentDisplayReference(connectionId: string, transactionId: string): string {
  const digest = createHash('sha256').update(JSON.stringify([connectionId, transactionId])).digest('hex');
  return [digest.slice(0, 4), digest.slice(4, 8), digest.slice(8, 12)].join('-').toUpperCase();
}
