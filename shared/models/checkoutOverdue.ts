/**
 * The one definition of "overdue" for a checkout (plan 2026-11-09-asset-checkout-parity, F027):
 * the checkout is open, not checked in, has an expected check-in instant, and that instant is before now.
 *
 * Every read model that returns `is_overdue` goes through `isCheckoutOverdue`; queries that filter in SQL use
 * `openCheckoutOverdueSql`, its twin. Keep the two in step.
 */

export interface OverdueCheckoutFields {
  state?: string | null;
  checked_in_at?: string | Date | null;
  expected_checkin_at?: string | Date | null;
}

const toMs = (value: string | Date | null | undefined): number => {
  if (value === null || value === undefined || value === '') return Number.NaN;
  return value instanceof Date ? value.getTime() : Date.parse(value);
};

export function isCheckoutOverdue(checkout: OverdueCheckoutFields, now: Date | number = new Date()): boolean {
  if (checkout.state !== 'open') return false;
  if (checkout.checked_in_at !== null && checkout.checked_in_at !== undefined) return false;
  const expectedMs = toMs(checkout.expected_checkin_at);
  const nowMs = typeof now === 'number' ? now : now.getTime();
  return Number.isFinite(expectedMs) && expectedMs < nowMs;
}

/**
 * SQL twin of `isCheckoutOverdue` for a `checkouts` table alias (a trusted identifier, never user input).
 * `nowExpression` defaults to the database clock.
 */
export function openCheckoutOverdueSql(alias: string, nowExpression = 'now()'): string {
  if (!/^[a-z_][a-z0-9_]*$/i.test(alias)) throw new Error(`Invalid checkouts alias: ${alias}`);
  return `${alias}.state = 'open' AND ${alias}.checked_in_at IS NULL AND ${alias}.expected_checkin_at IS NOT NULL AND ${alias}.expected_checkin_at < ${nowExpression}`;
}
