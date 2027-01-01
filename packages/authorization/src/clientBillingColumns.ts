/**
 * The pure rules about a client's billing columns: which columns they are, and what a write payload
 * changes. No permission lookups here; `@alga-psa/auth/lib/clientBillingProjection` re-exports these
 * beside the checks that use them.
 */

/**
 * The billing columns of a client record: payment terms, billing cycle, credit limit and the
 * invoicing settings (`clients` table, `IClient`). Enumerated here and nowhere else.
 *
 * `credit_balance` is not stored on `clients`; readers derive it from credit tracking and attach
 * it to the row, so it is hidden with the stored credit settings.
 */
export const CLIENT_BILLING_COLUMNS = [
  'billing_type',
  'payment_terms',
  'billing_cycle',
  'credit_limit',
  'credit_balance',
  'preferred_payment_method',
  'auto_invoice',
  'invoice_delivery_method',
  'invoice_template_id',
  'billing_contact_id',
  'billing_email',
] as const;

export type ClientBillingColumn = (typeof CLIENT_BILLING_COLUMNS)[number];

/** Pure: a copy of `client` without the billing columns. */
export function omitClientBillingColumns<T extends object>(client: T): T {
  const copy: Record<string, unknown> = { ...(client as Record<string, unknown>) };
  for (const column of CLIENT_BILLING_COLUMNS) delete copy[column];
  return copy as T;
}

const NUMERIC_TEXT = /^[+-]?(\d+\.?\d*|\.\d+)$/;

/** Writers store `''` and `undefined` as null, so compare them as null. */
function normalizeBillingValue(value: unknown): unknown {
  return value === undefined || value === '' ? null : value;
}

function billingValuesEqual(next: unknown, stored: unknown): boolean {
  const a = normalizeBillingValue(next);
  const b = normalizeBillingValue(stored);
  if (a === null || b === null) return a === b;
  if (a instanceof Date || b instanceof Date) {
    const at = a instanceof Date ? a.getTime() : new Date(a as string | number).getTime();
    const bt = b instanceof Date ? b.getTime() : new Date(b as string | number).getTime();
    return !Number.isNaN(at) && at === bt;
  }
  const isNumeric = (v: unknown) =>
    (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && NUMERIC_TEXT.test(v.trim()));
  // Postgres returns decimals as strings: "500.00" is the same value as 500.
  if (isNumeric(a) && isNumeric(b)) {
    return Number(a) === Number(b);
  }
  if (typeof a === 'object' || typeof b === 'object') {
    return JSON.stringify(a) === JSON.stringify(b);
  }
  return a === b;
}

/**
 * Pure: which billing columns `update` would actually change against the `existing` row.
 * A key counts as changed when it is present in `update` and its value differs from the stored one.
 * A present value equal to the stored value is grandfathered, so a full-record round-trip still saves.
 * `credit_balance` is not a stored column and is ignored. Keys absent from `update` are not changes.
 */
export function partitionClientBillingWrite(
  update: Record<string, unknown>,
  existing: Record<string, unknown>,
): { changedBillingFields: ClientBillingColumn[]; nonBillingUpdate: Record<string, unknown> } {
  const changedBillingFields: ClientBillingColumn[] = [];
  const nonBillingUpdate: Record<string, unknown> = {};
  const billing = new Set<string>(CLIENT_BILLING_COLUMNS);
  for (const [key, value] of Object.entries(update)) {
    if (!billing.has(key)) {
      nonBillingUpdate[key] = value;
      continue;
    }
    if (key === 'credit_balance') continue;
    if (!billingValuesEqual(value, existing[key])) changedBillingFields.push(key as ClientBillingColumn);
  }
  return { changedBillingFields, nonBillingUpdate };
}

/** The billing values a new client gets when none are given: the `clients` column defaults. */
export const NEW_CLIENT_BILLING_DEFAULTS = {
  billing_cycle: 'monthly',
  auto_invoice: false,
} as const;

/**
 * Pure: the billing columns a create payload sets to something other than what a new client gets
 * anyway. Absent, `undefined`, `null`, `''` and the defaults are not supplied values.
 */
export function billingValuesSuppliedOnCreate(data: object): ClientBillingColumn[] {
  const given = Object.fromEntries(
    Object.entries(data).filter(([, value]) => value !== undefined && value !== null && value !== ''),
  );
  return partitionClientBillingWrite(given, NEW_CLIENT_BILLING_DEFAULTS).changedBillingFields;
}

/**
 * Applies the billing write permission to a create payload. `canWrite` is asked only when billing
 * values were supplied. When it says no, every billing column is removed, so the client is created
 * with the default billing settings, and `refused` names the supplied columns.
 */
export async function gateClientBillingOnCreate<T extends object>(
  data: T,
  canWrite: () => Promise<boolean>,
): Promise<{ data: T; refused: ClientBillingColumn[] }> {
  const supplied = billingValuesSuppliedOnCreate(data);
  if (supplied.length === 0 || (await canWrite())) return { data, refused: [] };
  return { data: omitClientBillingColumns(data), refused: supplied };
}
