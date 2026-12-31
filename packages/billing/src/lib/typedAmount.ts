import { decimalTextToMinorUnits, minorUnitsToDecimalText } from '@alga-psa/core/formatters';
import { numberToText, textToNumber } from '@alga-psa/ui/lib/numberText';

/** A typed amount in the currency's minor units; undefined when it has more decimals than the currency. */
export function typedAmountToMinorUnits(amount: number, currency: string): number | undefined {
  try {
    return decimalTextToMinorUnits(numberToText(amount), currency) ?? undefined;
  } catch {
    return undefined;
  }
}

export function minorUnitsToTypedAmount(minor: number | null | undefined, currency: string): number | undefined {
  if (minor == null) return undefined;
  try {
    return textToNumber(minorUnitsToDecimalText(minor, currency));
  } catch {
    return undefined;
  }
}
