/**
 * Identities Alga writes to Xero for AlgaPay adjustments, shared by the poller
 * and the adjustment provider so echo suppression compares identical values.
 */
const PREFIX = 'algapay:';
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const REFERENCE = new RegExp(`^${PREFIX}((?:cash-note-refund:)?${UUID}(?::${UUID})?)(?: \\| .*)?$`, 'i');

/** The Reference stored on a credit note or payment for a stable step reference. */
export function xeroAdjustmentReference(reference: string, sourceInvoiceNumber?: string | null): string {
  const value = `${PREFIX}${reference}`;
  return sourceInvoiceNumber ? `${value} | ${sourceInvoiceNumber}`.slice(0, 255) : value;
}

export function parseXeroAdjustmentReference(value: unknown): string | undefined {
  return typeof value === 'string' ? REFERENCE.exec(value)?.[1] : undefined;
}

export function xeroAllocationExternalId(creditNoteId: string, allocationId: string): string {
  return `creditnote:${creditNoteId}:alloc:${allocationId}`;
}

/** An allocation has no revision of its own: the note's timestamp plus the amount. */
export function xeroAllocationSyncToken(noteUpdatedDateUtc: unknown, amountMinor: number): string {
  return `${noteUpdatedDateUtc != null ? String(noteUpdatedDateUtc) : ''}:${amountMinor}`;
}
