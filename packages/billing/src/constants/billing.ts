/**
 * Shared billing enums.
 *
 * Label-localized option lists live in `packages/billing/src/hooks/useBillingEnumOptions.ts`.
 * See `.ai/translation/enum-labels-pattern.md` for the rationale.
 *
 * The `*_DISPLAY` / `*_OPTIONS` exports below are preserved for backwards compatibility
 * with consumers that have not yet been migrated to the hook pattern. They ship hardcoded
 * English strings and bypass `t()`, so **do not import them into new code**.
 */

import type { CanonicalRecurringFrequency } from '@alga-psa/shared/billingClients/recurringMemberRate';

export const CONTRACT_LINE_TYPE_VALUES = ['Fixed', 'Hourly', 'Usage'] as const;
export type ContractLineType = (typeof CONTRACT_LINE_TYPE_VALUES)[number];

export const BILLING_FREQUENCY_VALUES = ['weekly', 'monthly', 'quarterly', 'annually'] as const;
export type BillingFrequency = (typeof BILLING_FREQUENCY_VALUES)[number];

/**
 * Minimum billable time and round-up interval, in minutes, a new hourly contract
 * line is created with. It is a real value the user sees prefilled in the wizard
 * and on the review step, never a silent server-side fallback: an explicit 0 means
 * "no minimum" / "no rounding" and must survive.
 */
export const DEFAULT_HOURLY_MINUTES = 15;

export const DEFAULT_QUOTE_VALIDITY_DAYS = 30;
export const MIN_QUOTE_VALIDITY_DAYS = 1;
export const MAX_QUOTE_VALIDITY_DAYS = 365;

export const getQuoteValidityDays = (value: unknown): number =>
  isValidQuoteValidityDays(value)
    ? value
    : DEFAULT_QUOTE_VALIDITY_DAYS;

export const isValidQuoteValidityDays = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= MIN_QUOTE_VALIDITY_DAYS && value <= MAX_QUOTE_VALIDITY_DAYS;

/**
 * English fallbacks for {@link CONTRACT_LINE_TYPE_VALUES}. Consumed as `defaultValue`
 * by `useContractLineTypeOptions` / `useFormatContractLineType` so the UI stays readable
 * when the `features/billing` namespace has not loaded yet.
 */
export const CONTRACT_LINE_TYPE_LABEL_DEFAULTS: Record<ContractLineType, string> = {
  Fixed: 'Fixed',
  Hourly: 'Hourly',
  Usage: 'Usage Based',
};

/**
 * English fallbacks for {@link BILLING_FREQUENCY_VALUES}. Consumed as `defaultValue`
 * by `useBillingFrequencyOptions` / `useFormatBillingFrequency`.
 */
export const BILLING_FREQUENCY_LABEL_DEFAULTS: Record<BillingFrequency, string> = {
  weekly: 'Weekly',
  monthly: 'Monthly',
  quarterly: 'Quarterly',
  annually: 'Annually',
};

/**
 * English fallbacks for a cadence written as the period an amount covers
 * ("A$1,723.92 per year"). Keyed by the canonical cadence from
 * `canonicalRecurringFrequency`, which also covers `semi-annually` on stored
 * lines. Consumed as `defaultValue` by `useFormatBillingPeriod`.
 */
export const BILLING_PERIOD_LABEL_DEFAULTS: Record<CanonicalRecurringFrequency, string> = {
  weekly: 'per week',
  'bi-weekly': 'per two weeks',
  monthly: 'per month',
  quarterly: 'per quarter',
  'semi-annually': 'per half-year',
  annually: 'per year',
};

/**
 * @deprecated Hardcoded English. Use `useContractLineTypeOptions` / `useFormatContractLineType`
 * from `@alga-psa/billing/hooks/useBillingEnumOptions` instead.
 */
export const CONTRACT_LINE_TYPE_DISPLAY: Record<string, string> = {
  ...CONTRACT_LINE_TYPE_LABEL_DEFAULTS,
};

/**
 * @deprecated Hardcoded English. Use `useContractLineTypeOptions` from
 * `@alga-psa/billing/hooks/useBillingEnumOptions` instead.
 */
export const CONTRACT_LINE_TYPE_OPTIONS = Object.entries(CONTRACT_LINE_TYPE_DISPLAY).map(([value, label]) => ({
  value,
  label,
}));

/**
 * @deprecated Backwards-compat alias for {@link CONTRACT_LINE_TYPE_DISPLAY}.
 */
export const PLAN_TYPE_DISPLAY = CONTRACT_LINE_TYPE_DISPLAY;

/**
 * @deprecated Backwards-compat alias for {@link CONTRACT_LINE_TYPE_OPTIONS}.
 */
export const PLAN_TYPE_OPTIONS = CONTRACT_LINE_TYPE_OPTIONS;

/**
 * @deprecated Hardcoded English. Use `useBillingFrequencyOptions` / `useFormatBillingFrequency`
 * from `@alga-psa/billing/hooks/useBillingEnumOptions` instead.
 */
export const BILLING_FREQUENCY_DISPLAY: Record<string, string> = {
  ...BILLING_FREQUENCY_LABEL_DEFAULTS,
};

/**
 * @deprecated Hardcoded English. Use `useBillingFrequencyOptions` from
 * `@alga-psa/billing/hooks/useBillingEnumOptions` instead.
 */
export const BILLING_FREQUENCY_OPTIONS = Object.entries(BILLING_FREQUENCY_DISPLAY).map(([value, label]) => ({
  value,
  label,
}));
