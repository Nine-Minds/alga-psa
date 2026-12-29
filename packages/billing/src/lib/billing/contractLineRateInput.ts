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
