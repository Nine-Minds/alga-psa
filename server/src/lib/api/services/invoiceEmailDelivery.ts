import { createHash } from 'node:crypto';
import { v5 as uuidv5 } from 'uuid';
import type { DeliveryLedger } from '@shared/lib/deliveryLedger';
import { ConflictError } from '../middleware/apiErrors';
import type { SendInvoice } from '../schemas/invoiceSchemas';

export const INVOICE_EMAIL_LEDGER: DeliveryLedger = {
  table: 'invoice_email_deliveries',
  keyColumns: ['invoice_id', 'operation_key', 'recipient'],
  reclaimable: ['pending', 'failed'],
};

export interface InvoiceEmailDeliveryRow {
  recipient: string;
  request_fingerprint: string;
  invoice_finalization_id: string | null;
  state: 'pending' | 'sending' | 'sent' | 'failed';
  attempts: number;
  completed_at: Date | null;
}

export function invoiceEmailOperation(data: SendInvoice) {
  const recipients = [...new Set(data.email_addresses)];
  const fingerprint = createHash('sha256').update(JSON.stringify({
    recipients: [...recipients].sort(),
    subject: data.subject,
    message: data.message,
    includePdf: data.include_pdf !== false,
  })).digest('hex');
  return {
    recipients,
    fingerprint,
    key: { invoice_id: data.invoice_id, operation_key: data.delivery_id ?? uuidv5(fingerprint, data.invoice_id) },
  };
}

export class InvoiceDeliveryIncompleteError extends ConflictError {
  constructor(deliveryId: string, rows: InvoiceEmailDeliveryRow[], reason?: string) {
    super(reason ?? 'Invoice email delivery is incomplete.', {
      delivery_id: deliveryId,
      delivered: rows.filter(({ state }) => state === 'sent').map(({ recipient }) => recipient),
      outstanding: rows.filter(({ state }) => state !== 'sent').map(({ recipient }) => recipient),
      retryable: rows.filter(({ state }) => state === 'pending' || state === 'failed').map(({ recipient }) => recipient),
      unconfirmed: rows.filter(({ state }) => state === 'sending').map(({ recipient }) => recipient),
    });
  }
}
