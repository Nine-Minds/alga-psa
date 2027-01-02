import { OpaqueReferenceSchema, sanitizeAlgaPayErrorMessage } from '@alga-psa/shared/lib/algapay';
import { z } from 'zod';

const uuid = z.string().uuid().transform(id => id.toLowerCase());
const minorUnits = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const positiveMinorUnits = minorUnits.min(1);
const maxTextLength = 500;

/** Detect compact or grouped IBANs in prose using the IBAN check digits. */
function containsIban(value: string): boolean {
  const candidates = value.toUpperCase().matchAll(/\b(?=([A-Z]{2}\d{2}[A-Z0-9]*(?:[\s.-]+[A-Z0-9]+)*))/g);
  for (const [, candidate] of candidates) {
    let iban = '';
    for (const group of candidate.split(/[\s.-]+/)) {
      iban += group;
      if (iban.length > 34) break;
      if (iban.length < 15) continue;
      const rearranged = iban.slice(4) + iban.slice(0, 4);
      let remainder = 0;
      for (const character of rearranged) {
        const digit = Number.parseInt(character, 36);
        remainder = (remainder * (digit < 10 ? 10 : 100) + digit) % 97;
      }
      if (remainder === 1) return true;
    }
  }
  return false;
}

function excludesPaymentDetails(value: string): boolean {
  if (value.length > maxTextLength) return false;
  const normalized = value.normalize('NFKC').replace(/\p{Pd}/gu, '-').replace(/\p{Cf}/gu, '');
  return sanitizeAlgaPayErrorMessage(normalized) === normalized
    && !/\b\d(?:[\s.-]*\d){12,}\b/u.test(normalized)
    && !containsIban(normalized)
    && !/\b(?:iban|routing(?:[\s_-]+number)?|account(?:[\s_-]+number)?|card(?:[\s_-]+number)?|cvv|cvc|security[\s_-]+code)["']?\s*[:=#-]?\s*["']?[a-z]*\d/iu.test(normalized);
}

const reference = OpaqueReferenceSchema
  .refine(value => !/[\p{Cc}\p{Cf}\s]/u.test(value) && excludesPaymentDetails(value));
const privateOrClientText = z.string().trim().min(1).max(maxTextLength).refine(excludesPaymentDetails);

export const adjustmentDetailInput = z.object({ adjustmentId: uuid }).strict();
export const adjustmentRetryInput = adjustmentDetailInput.extend({ legId: uuid, failedAttemptId: uuid }).strict();
export const adjustmentConvertInput = adjustmentRetryInput;
export const adjustmentReleaseInput = adjustmentRetryInput.extend({
  resolution: privateOrClientText.refine(value => /[\p{L}\p{N}]/u.test(value)),
}).strict();
export type AdjustmentReleaseInput = z.infer<typeof adjustmentReleaseInput>;
export type AdjustmentRetryInput = z.infer<typeof adjustmentRetryInput>;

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
  // The server loads any approved mapping for the selected invoice.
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

const repayment = quoteInput.extend({ mode: z.literal('repayment') });
const correction = quoteInput.extend({ mode: z.enum(['refund', 'credit', 'split']), selection });

function validLegAmounts(input: z.infer<typeof repayment> | z.infer<typeof correction>) {
  const { cash, futureCredit, gross, mode } = input;
  if (gross - cash !== futureCredit) return false;
  if (mode === 'split') return cash > 0 && futureCredit > 0;
  return mode === 'credit' ? futureCredit === gross : cash === gross;
}

export const adjustmentQuoteInput = z.union([repayment.strict(), correction.strict()]).refine(validLegAmounts);

const submissionFields = {
  submissionKey: z.string().trim().pipe(z.union([uuid, reference])),
  expectedQuoteRevision: z.string().regex(/^v1:[a-f0-9]{64}$/),
};

export const adjustmentSubmissionInput = z.union([
  repayment.extend(submissionFields).strict(),
  correction.extend(submissionFields).strict(),
]).refine(validLegAmounts);

// Only previews can ask the server to derive the exact selected-line gross.
export const adjustmentPreviewInput = z.union([
  adjustmentQuoteInput,
  correction.omit({ gross: true, cash: true, futureCredit: true }).extend({
    selection: selection.options[0],
    cash: positiveMinorUnits.optional(),
  }).strict().refine(input => (input.mode === 'split') === (input.cash !== undefined)),
]);

export const adjustmentReceiptInput = z.union([
  adjustmentDetailInput,
  adjustmentInvoiceInput.extend({
    submissionKey: submissionFields.submissionKey,
    transactionReference: reference.optional(),
  }).strict(),
]);

export type AdjustmentSubmission = z.output<typeof adjustmentSubmissionInput>;
