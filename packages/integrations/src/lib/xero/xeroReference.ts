/**
 * How an exported Xero invoice's Reference is built from its Alga invoice number,
 * and how a Reference is recognised again (alga-2026-0002746). Pure, so the
 * adapter and the client share one definition.
 */

/** What follows the invoice number in a Reference that also carries the PO. */
export const XERO_REFERENCE_PO_SEPARATOR = ' | PO ';

/** Xero stores at most 255 characters in Reference. */
const XERO_REFERENCE_MAX_LENGTH = 255;

export function buildXeroInvoiceReference(baseReference: string, poNumber?: string | null): string {
  const reference = poNumber ? `${baseReference}${XERO_REFERENCE_PO_SEPARATOR}${poNumber}` : baseReference;
  return reference.length > XERO_REFERENCE_MAX_LENGTH ? reference.slice(0, XERO_REFERENCE_MAX_LENGTH) : reference;
}

/**
 * Whether a Xero Reference was built from `number`: the number alone, or the
 * number then `XERO_REFERENCE_PO_SEPARATOR` and the PO. Anchored at the end of
 * the number, so a longer number that merely starts with it does not match.
 */
export function referenceCarriesNumber(reference: unknown, number: string): boolean {
  if (typeof reference !== 'string' || number.length === 0) {
    return false;
  }
  return reference === number || reference.startsWith(`${number}${XERO_REFERENCE_PO_SEPARATOR}`);
}
