/**
 * Pure formatting, parsing, and edit-initialization helpers for contract-line
 * member rate inputs. Keeps catalog-priced recurring products (`null` override)
 * distinct from an explicit `0.00` (`0` cents) override.
 */

/** Format a minor-unit rate for an `<input>` value; null/undefined renders empty. */
export function rateInputValue(cents: number | null | undefined): string {
  if (cents === null || cents === undefined || !Number.isFinite(cents)) {
    return '';
  }
  return (cents / 100).toFixed(2);
}

/**
 * Parse a recurring product override rate input string into minor units (cents).
 * - Empty or whitespace-only string -> `null` (no override; use catalog price).
 * - Valid non-negative number (including `'0'` and `'0.00'`) -> integer minor units.
 * - Invalid or negative text -> `null`.
 */
export function parseProductRateInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === '') {
    return null;
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return null;
  }
  const cents = Math.round(parsed * 100);
  return cents === 0 ? 0 : cents;
}

/**
 * Initial override rate (minor units) for a recurring product member in Contract
 * Lines edit mode, matching the invoice engine and effective-boundary policy:
 * - Effective boundary with `price_policy === 'catalog'` -> `null` (no override).
 * - Effective boundary with `price_policy === 'override'` -> effective override rate.
 * - No boundary policy -> `configuration.custom_rate ?? service_line_custom_rate ?? null`,
 *   ignoring any legacy/quoted fixed-config `base_rate` that billing does not read.
 */
export function resolveInitialRecurringProductRate(serviceConfig: {
  configuration: { custom_rate?: number | null };
  typeConfig?: { price_policy?: string | null; base_rate?: number | null } | null;
  service_line_custom_rate?: number | null;
}): number | null {
  if (serviceConfig.typeConfig?.price_policy === 'catalog') {
    return null;
  }
  if (serviceConfig.typeConfig?.price_policy === 'override') {
    return (
      serviceConfig.typeConfig.base_rate ??
      serviceConfig.configuration.custom_rate ??
      serviceConfig.service_line_custom_rate ??
      null
    );
  }
  return (
    serviceConfig.configuration.custom_rate ??
    serviceConfig.service_line_custom_rate ??
    null
  );
}

/**
 * Parse a non-product rate input (unit, hourly, usage, share) into minor units.
 * Empty or unparseable text -> `undefined` (no rate entered). Negative values
 * pass through so the save action can refuse them.
 */
export function parseRateInput(raw: string): number | undefined {
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) ? Math.round(parsed * 100) : undefined;
}
