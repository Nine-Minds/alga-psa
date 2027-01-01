export type ContractWizardBillingTiming = 'arrears' | 'advance';

export interface StoredTimingLineLike {
  contract_line_type?: string | null;
  billing_timing?: string | null;
}

/**
 * Normalizes a contract-level or line-level billing timing value.
 * Returns `'arrears' | 'advance'` for valid values, or `null` when absent/unrecognized.
 */
export function normalizeContractBillingTiming(
  value: string | null | undefined,
): ContractWizardBillingTiming | null {
  if (value === 'advance' || value === 'arrears') {
    return value;
  }
  return null;
}

/**
 * Resolves the contract-wide Basics billing timing default when resuming a draft.
 *
 * Uses the persisted `contracts.billing_timing` column when present; falls back
 * to line-based inference (Fixed lines first, then any line, then `'arrears'`)
 * for legacy or quote-converted drafts where the column is `NULL`.
 */
export function resolveResumedContractBillingTiming(
  storedContractTiming: string | null | undefined,
  detailedLines: ReadonlyArray<StoredTimingLineLike>,
): ContractWizardBillingTiming {
  const persisted = normalizeContractBillingTiming(storedContractTiming);
  if (persisted) {
    return persisted;
  }

  const orderedLines = [
    ...detailedLines.filter((line) => line.contract_line_type === 'Fixed'),
    ...detailedLines,
  ];
  for (const line of orderedLines) {
    const inferred = normalizeContractBillingTiming(line.billing_timing);
    if (inferred) {
      return inferred;
    }
  }

  return 'arrears';
}

/**
 * Resolves a resumed fixed line's or products line's billing timing override.
 *
 * Returns `undefined` (inherit contract default) when the stored line timing is
 * absent or matches the resolved contract default, and preserves an explicit
 * `'arrears' | 'advance'` override when it differs.
 */
export function resolveResumedLineBillingTiming(
  storedLineTiming: string | null | undefined,
  contractBillingTiming: ContractWizardBillingTiming,
): ContractWizardBillingTiming | undefined {
  const normalized = normalizeContractBillingTiming(storedLineTiming);
  if (!normalized || normalized === contractBillingTiming) {
    return undefined;
  }
  return normalized;
}
