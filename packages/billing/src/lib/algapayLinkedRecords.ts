/**
 * Which records belong to a posted AlgaPay adjustment, and what generic edit,
 * void, delete and reversal paths must therefore refuse.
 *
 * `algapay_adjustment_effects` is the link table. Every writer path asks here
 * instead of querying it directly. Authoritative callers run inside their own
 * transaction, after taking the invoice row lock: adjustment submission and
 * every posting path take that lock too, so a committed link is visible.
 */
import { tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';

/** A refund credit note: `issued` carries spendable credit, `consumed` is a spent price correction. */
export type LinkedRefundNoteKind = 'issued' | 'consumed';

export interface LinkedInvoiceRecords {
  refundNote: LinkedRefundNoteKind | null;
  /** Present when this invoice is the source of at least one adjustment. */
  source: {
    /** False only when every adjustment is a fully settled repayment (cash reversal alone). */
    blocksVoid: boolean;
  } | null;
}

export interface LinkedRecordRefusal {
  code: 'linked_refund_note' | 'linked_adjustment_source';
  message: string;
  messageKey: string;
}

const KEY_PREFIX = 'msp/invoicing:errors';

const REFUND_NOTE_MESSAGE =
  'This credit note records an AlgaPay refund correction. It cannot be voided, deleted, unfinalized or changed.';

export const LINKED_PAYMENT_MESSAGE =
  'This payment is linked to an AlgaPay refund correction and cannot be reversed here.';

export const LINKED_TRANSACTION_MESSAGE =
  'This transaction belongs to an AlgaPay refund correction and cannot be edited, deleted, approved, rejected or reversed.';

export const LINKED_REFUND_MESSAGE =
  'This invoice has an AlgaPay refund or credit on record. Refund it through AlgaPay; a refund recorded here would not be linked to that correction.';

export const LINKED_RESTORATION_MESSAGE =
  'A restoration of an AlgaPay refund credit draw cannot be recorded through transaction create or edit.';

async function findRefundNoteKind(
  conn: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string,
): Promise<LinkedRefundNoteKind | null> {
  const db = tenantDb(conn, tenant);
  const effects = () => db.table('algapay_adjustment_effects');

  if (await effects().where({ credit_note_invoice_id: invoiceId }).first('effect_id')) return 'issued';
  if (await effects().where({ consumed_credit_note_invoice_id: invoiceId }).first('effect_id')) return 'consumed';

  // Pods older than the column link a consumed note only through the metadata
  // of its correction transaction.
  const unlinked = await effects()
    .where({ effect_kind: 'consumed_adjustment', consumed_credit_note_invoice_id: null })
    .select('transaction_id');
  if (!unlinked?.length) return null;
  const correction = await db.table('transactions')
    .whereIn('transaction_id', unlinked.map((effect: any) => effect.transaction_id))
    .whereRaw("metadata->>'algapay_consumed_credit_note_id' = ?", [invoiceId])
    .first('transaction_id');
  return correction ? 'consumed' : null;
}

export async function findLinkedInvoiceRecords(
  conn: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string,
): Promise<LinkedInvoiceRecords> {
  const db = tenantDb(conn, tenant);
  const refundNote = await findRefundNoteKind(conn, tenant, invoiceId);

  const adjustments = () => db.table('algapay_adjustments').where({ source_invoice_id: invoiceId });
  if (!await adjustments().first('adjustment_id')) return { refundNote, source: null };

  const adjustmentIds = () => adjustments().select('adjustment_id');
  const posted = await db.table('algapay_adjustment_effects')
    .whereIn('effect_kind', ['consumed_adjustment', 'credit_issuance'])
    .whereIn('adjustment_id', adjustmentIds())
    .first('effect_id');
  const unresolved = posted ? undefined : await db.table('algapay_adjustment_legs')
    .whereIn('adjustment_id', adjustmentIds())
    .whereNotIn('state', ['succeeded', 'replaced'])
    .first('leg_id');

  return { refundNote, source: { blocksVoid: Boolean(posted || unresolved) } };
}

function refundNoteRefusal(): LinkedRecordRefusal {
  return {
    code: 'linked_refund_note',
    message: REFUND_NOTE_MESSAGE,
    messageKey: `${KEY_PREFIX}.void.linkedRefundNote`,
  };
}

/** Refund notes and source invoices whose correction already reduced the sale. */
export async function findLinkedVoidRefusal(
  conn: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string,
): Promise<LinkedRecordRefusal | null> {
  const links = await findLinkedInvoiceRecords(conn, tenant, invoiceId);
  if (links.refundNote) return refundNoteRefusal();
  if (!links.source?.blocksVoid) return null;
  return {
    code: 'linked_adjustment_source',
    message:
      'This invoice has an AlgaPay refund correction that is posted or still in progress. Voiding it would count the refund twice.',
    messageKey: `${KEY_PREFIX}.void.linkedAdjustmentSource`,
  };
}

/** Unfinalize and delete: refund notes and the source invoice of any adjustment. */
export async function findLinkedReopenRefusal(
  conn: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string,
): Promise<LinkedRecordRefusal | null> {
  const links = await findLinkedInvoiceRecords(conn, tenant, invoiceId);
  if (links.refundNote) return refundNoteRefusal();
  if (!links.source) return null;
  return {
    code: 'linked_adjustment_source',
    message: 'This invoice has an AlgaPay refund or return on record. It cannot be unfinalized or deleted.',
    messageKey: `${KEY_PREFIX}.invoice.linkedAdjustmentSource`,
  };
}

/** Line, billing-profile and tax-source edits, and re-finalizing: refund notes only. */
export async function findLinkedRefundNoteRefusal(
  conn: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string,
): Promise<LinkedRecordRefusal | null> {
  return await findRefundNoteKind(conn, tenant, invoiceId) ? refundNoteRefusal() : null;
}

/** A payment or credit application aimed at a refund note. REST callers receive it as a 409. */
export class LinkedRefundNoteError extends Error {
  readonly statusCode = 409;
  readonly code = 'CONFLICT';
  readonly messageKey: string;

  constructor(refusal: LinkedRecordRefusal) {
    super(refusal.message);
    this.name = 'LinkedRefundNoteError';
    this.messageKey = refusal.messageKey;
  }
}

/** For writers that post money or credit against an invoice. */
export async function assertNotLinkedRefundNote(
  conn: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string,
): Promise<void> {
  const refusal = await findLinkedRefundNoteRefusal(conn, tenant, invoiceId);
  if (refusal) throw new LinkedRefundNoteError(refusal);
}

/** Source payments of adjustments and the reversal payments they posted. */
export async function isLinkedAdjustmentPayment(
  conn: Knex | Knex.Transaction,
  tenant: string,
  paymentId: string,
): Promise<boolean> {
  const db = tenantDb(conn, tenant);
  if (await db.table('algapay_adjustments').where({ source_payment_id: paymentId }).first('adjustment_id')) {
    return true;
  }
  return Boolean(await db.table('algapay_adjustment_effects')
    .where({ reversal_payment_id: paymentId })
    .first('effect_id'));
}

interface LinkableTransaction {
  transaction_id: string;
  invoice_id?: string | null;
  type?: string | null;
  metadata?: Record<string, unknown> | string | null;
}

/** The only form readers of `reversal_of` and `partial_reversal_of` can match against a transaction ID. */
const TRANSACTION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseMetadata(metadata: LinkableTransaction['metadata']): Record<string, unknown> | null | undefined {
  return typeof metadata === 'string' ? JSON.parse(metadata) as Record<string, unknown> : metadata;
}

/**
 * True for a row that readers take as the full or partial restoration of a
 * linked credit application. Safe on caller input: `reversal_of` and
 * `partial_reversal_of` are free-form.
 */
export async function restoresLinkedCreditApplication(
  conn: Knex | Knex.Transaction,
  tenant: string,
  transaction: Pick<LinkableTransaction, 'type' | 'metadata'>,
): Promise<boolean> {
  if (transaction.type !== 'credit_adjustment') return false;
  const metadata = parseMetadata(transaction.metadata);
  const restored = [metadata?.reversal_of, metadata?.partial_reversal_of]
    .filter((id): id is string => typeof id === 'string' && TRANSACTION_ID_PATTERN.test(id));
  if (restored.length === 0) return false;
  return Boolean(await tenantDb(conn, tenant).table('algapay_adjustment_effects')
    .where({ effect_kind: 'credit_application' })
    .whereIn('transaction_id', restored)
    .first('effect_id'));
}

/**
 * A linked posting, the restoration row of a linked credit application, or the
 * ledger side of an adjustment's source payment.
 */
export async function isLinkedAdjustmentTransaction(
  conn: Knex | Knex.Transaction,
  tenant: string,
  transaction: LinkableTransaction,
): Promise<boolean> {
  const db = tenantDb(conn, tenant);
  const effects = () => db.table('algapay_adjustment_effects');
  if (await effects().where({ transaction_id: transaction.transaction_id }).first('effect_id')) return true;

  if (await restoresLinkedCreditApplication(conn, tenant, transaction)) return true;

  const metadata = parseMetadata(transaction.metadata);
  const providerTransactionId = metadata?.algapay_transaction_id;
  if (
    transaction.invoice_id &&
    ['payment', 'partial_payment'].includes(String(transaction.type)) &&
    typeof providerTransactionId === 'string'
  ) {
    return Boolean(await db.table('algapay_adjustments')
      .where({ source_invoice_id: transaction.invoice_id, source_transaction_id: providerTransactionId })
      .first('adjustment_id'));
  }
  return false;
}
