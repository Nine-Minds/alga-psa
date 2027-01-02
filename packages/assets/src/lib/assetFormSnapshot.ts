import type { CheckoutHolderKind } from '@alga-psa/types';
import { numberToText } from '@alga-psa/ui/lib/numberText';
import { parseMoneyToMinorUnits } from './money';

/** The part of the asset form a user can edit and would lose by leaving. */
export interface AssetFormEditableState {
  formData: object;
  customAttributes: Record<string, unknown>;
  purchaseCostInput: number | undefined;
  holder: { kind: CheckoutHolderKind; id: string };
}

/**
 * Turns the editable state into a string, so two states are equal when saving them would mean the same:
 * `''`, `null` and `undefined` are all "no value", and key order does not matter.
 */
export function assetFormSnapshot(
  { formData, customAttributes, purchaseCostInput, holder }: AssetFormEditableState,
  /** The stored value; form data only holds `requestable` once the checkbox is touched. */
  loadedRequestable: boolean | undefined,
): string {
  const { requestable } = formData as { requestable?: boolean };
  const holderId = holder.id.trim();

  return JSON.stringify(comparable({
    formData: { ...formData, requestable: requestable ?? loadedRequestable ?? false },
    customAttributes,
    purchaseCost: parseMoneyToMinorUnits(numberToText(purchaseCostInput)),
    // No id means no holder, whatever kind is selected (as `applyAssetHolder` reads it).
    holder: holderId ? { kind: holder.kind, id: holderId } : null,
  }));
}

function comparable(value: unknown): unknown {
  if (value === '' || value === null || value === undefined) return undefined;
  if (Array.isArray(value)) return value.map(comparable);
  if (typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, entry]) => [key, comparable(entry)]),
  );
}
