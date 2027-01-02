/**
 * Shared validation and line-result row shaping for tax provider calculations
 * (both draft `calculate` and credit-note `refund`).
 */
import { TaxProviderError } from './errors';
import type { TaxProviderCalculation, TaxProviderDocumentInput, TaxProviderLine } from './types';

/** A missing or extra line must never turn into zero tax. */
export function assertTaxProviderAnswerMatches(
  input: TaxProviderDocumentInput,
  answer: TaxProviderCalculation,
): void {
  const reject = (problem: string): never => {
    throw new TaxProviderError(`The tax provider's answer does not match the invoice: ${problem}.`, {
      reason: 'rejected',
    });
  };
  const integer = (value: unknown, name: string) => {
    if (!Number.isSafeInteger(value)) reject(`${name} is not an integer amount`);
  };

  if (answer?.documentCode !== input.documentCode) reject('it is for another document');
  if (answer.currencyCode !== input.currencyCode) reject('it is in another currency');
  integer(answer.totalAmount, 'the total');
  integer(answer.taxableAmount, 'the taxable total');
  integer(answer.taxAmount, 'the tax total');
  if (!Array.isArray(answer.lines) || answer.lines.length !== input.lines.length) {
    reject('it has a different number of lines');
  }

  const unanswered = new Map(input.lines.map((line) => [line.lineId, line]));
  let taxSum = 0;
  for (const result of answer.lines) {
    const line = unanswered.get(result.lineId) ?? reject(`line ${result.lineId} is unknown or repeated`);
    unanswered.delete(result.lineId);
    integer(result.taxableAmount, 'a taxable amount');
    integer(result.taxAmount, 'a tax amount');
    if (result.taxAmount !== 0 && (line.isExempt || input.exemption.isExempt)) {
      reject(`exempt line ${line.lineId} has tax`);
    }
    if (!Array.isArray(result.jurisdictions)) reject('a line has no jurisdiction list');
    for (const jurisdiction of result.jurisdictions) {
      integer(jurisdiction.taxAmount, 'a jurisdiction tax amount');
      if (jurisdiction.taxableAmount !== null) integer(jurisdiction.taxableAmount, 'a jurisdiction taxable amount');
      const rate = jurisdiction.ratePercent;
      if (rate !== null && !(Number.isFinite(rate) && rate >= 0 && rate < 1000)) reject('a rate is out of range');
    }
    taxSum += result.taxAmount;
  }
  if (taxSum !== answer.taxAmount) reject('line tax does not add up to the total');
}

export interface TaxProviderLineResultInsertRow {
  tenant: string;
  invoice_id: string;
  item_id: string;
  jurisdiction_type: string | null;
  jurisdiction_code: string | null;
  jurisdiction_name: string | null;
  tax_name: string | null;
  rate_percent: number | null;
  taxable_amount: number | null;
  tax_amount: number;
}

export function buildTaxProviderLineResultRows(
  tenant: string,
  invoiceId: string,
  lines: readonly TaxProviderLine[],
  calculation: TaxProviderCalculation,
): TaxProviderLineResultInsertRow[] {
  const results = new Map(calculation.lines.map((line) => [line.lineId, line]));
  return lines.flatMap((line) => {
    const result = results.get(line.lineId);
    if (!result) return [];
    // Tax with no breakdown still gets a row, so the results add up to the line.
    const jurisdictions = result.jurisdictions.length || result.taxAmount === 0
      ? result.jurisdictions
      : [{
        jurisdictionType: null,
        jurisdictionCode: null,
        jurisdictionName: null,
        taxName: null,
        ratePercent: null,
        taxableAmount: result.taxableAmount,
        taxAmount: result.taxAmount,
      }];
    return jurisdictions.map((jurisdiction) => ({
      tenant,
      invoice_id: invoiceId,
      item_id: line.itemId,
      jurisdiction_type: jurisdiction.jurisdictionType,
      jurisdiction_code: jurisdiction.jurisdictionCode,
      jurisdiction_name: jurisdiction.jurisdictionName,
      tax_name: jurisdiction.taxName,
      rate_percent: jurisdiction.ratePercent,
      taxable_amount: jurisdiction.taxableAmount,
      tax_amount: jurisdiction.taxAmount,
    }));
  });
}
