import { OpaqueReferenceSchema, sanitizeAlgaPayErrorMessage } from '@alga-psa/shared/lib/algapay';
import { z } from 'zod';

const uuid = z.string().uuid().transform(id => id.toLowerCase());
const minorUnits = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const positiveMinorUnits = minorUnits.min(1);

function excludesPaymentDetails(value: string): boolean {
  return sanitizeAlgaPayErrorMessage(value) === value
    && !/\b(?:\d[\p{Zs}\t.-]?){12,}\d\b/u.test(value)
    && !/\b(?:iban|routing(?:\s+number)?|account(?:\s+number)?|card(?:\s+number)?|cvv|cvc|security\s+code)\s*[:=#-]?\s*[a-z]*\d[\da-z -]*/iu.test(value);
}

const reference = OpaqueReferenceSchema
  .refine(value => !/[\p{Cc}\p{Cf}\s]/u.test(value) && excludesPaymentDetails(value));
const privateOrClientText = z.string().trim().min(1).max(500).refine(excludesPaymentDetails);

export const adjustmentInvoiceInput = z.object({ invoiceId: uuid }).strict();
export const adjustmentCollectionsInput = adjustmentInvoiceInput.extend({ transactionReference: reference }).strict();

export const adjustmentSourceInput = adjustmentInvoiceInput.extend({
  paymentId: uuid,
  connectionId: uuid,
  allocationId: reference,
}).strict();

const lineSelection = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('whole'), lineId: uuid }).strict(),
  z.object({ kind: z.literal('quantity'), lineId: uuid, quantity: z.string()
    .max(32).regex(/^\d+(?:\.\d{1,6})?$/).refine(quantity => Number(quantity) > 0) }).strict(),
  z.object({ kind: z.literal('gross'), lineId: uuid, gross: positiveMinorUnits }).strict(),
]);

const selection = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('lines'), lines: z.array(lineSelection).min(1).refine(lines =>
    new Set(lines.map(line => line.lineId)).size === lines.length) }).strict(),
  // S3 reports which original tax and revenue mappings need resolution.
  z.object({ kind: z.literal('custom') }).strict(),
]);

const quoteInput = z.object({
  source: adjustmentSourceInput,
  gross: positiveMinorUnits,
  cash: minorUnits,
  futureCredit: minorUnits,
  reason: privateOrClientText.refine(reason => /[\p{L}\p{N}]/u.test(reason)),
  staffNotes: privateOrClientText.optional(),
  clientSafeText: privateOrClientText.optional(),
});

export const adjustmentQuoteInput = z.union([
  quoteInput.extend({ mode: z.literal('repayment') }).strict(),
  quoteInput.extend({ mode: z.enum(['refund', 'credit', 'split']), selection }).strict(),
]).refine(input => {
  const { cash, futureCredit, gross, mode } = input;
  if (gross - cash !== futureCredit) return false;
  if (mode === 'split') return cash > 0 && futureCredit > 0;
  return mode === 'credit' ? futureCredit === gross : cash === gross;
});
