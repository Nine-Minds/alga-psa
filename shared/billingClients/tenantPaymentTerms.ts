import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { DEFAULT_PAYMENT_TERMS, PAYMENT_TERMS, isPaymentTerms } from './paymentPreferences';
import { builtInTerms, paymentTermIdSchema, paymentTermRuleSchema, type PaymentTerm } from './paymentTermRules';
import { assertPaymentTermAssignment, InvalidPaymentTermError } from './paymentTermValidation';

export class InvalidLegacyPaymentTermError extends Error {
  constructor() {
    super('Choose an unrecognised legacy payment term value to map.');
  }
}

export interface UnrecognizedPaymentTermSummary {
  value: string;
  clientCount: number;
  billingProfileCount: number;
}

export interface RemapUnrecognizedPaymentTermResult {
  updatedClients: number;
  updatedBillingProfiles: number;
}

function fromRow(row: Record<string, any>): PaymentTerm {
  return {
    id: row.payment_term_id, name: row.name, active: row.is_active,
    rule: paymentTermRuleSchema.parse(row),
    ...(row.sort_order != null ? { sortOrder: Number(row.sort_order) } : {}),
  };
}

export async function listPaymentTerms(knex: Knex, tenant: string, includeArchived = false): Promise<PaymentTerm[]> {
  const query = tenantDb(knex, tenant).table('tenant_payment_terms');
  if (!includeArchived) query.where({ is_active: true });
  const rows = await query
    .orderBy('sort_order', 'asc')
    .orderByRaw('lower(name) asc')
    .orderBy('payment_term_id', 'asc');
  return [...builtInTerms, ...rows.map(fromRow)];
}

/** Existing assignments continue to resolve after archival. Invalid legacy text inherits. */
export async function findPaymentTerm(knex: Knex, tenant: string, id: unknown): Promise<PaymentTerm | null> {
  if (!paymentTermIdSchema.safeParse(id).success) return null;
  const builtin = builtInTerms.find(term => term.id === id);
  if (builtin) return builtin;
  const row = await tenantDb(knex, tenant).table('tenant_payment_terms').where({ payment_term_id: id }).first();
  return row ? fromRow(row) : null;
}

// Keep legacy descriptions readable without exposing unresolved catalog IDs.
export async function paymentTermDisplayName(knex: Knex, tenant: string, value: string): Promise<string | null> {
  if (!paymentTermIdSchema.safeParse(value).success) return value;
  return (await findPaymentTerm(knex, tenant, value))?.name ?? null;
}

export async function tenantDefaultTerm(knex: Knex, tenant: string) {
  const row = await tenantDb(knex, tenant).table('default_billing_settings').first('default_payment_terms');
  return findPaymentTerm(knex, tenant, row?.default_payment_terms);
}

export async function readTenantDefaultPaymentTerms(knex: Knex, tenant: string): Promise<string | null> {
  return (await tenantDefaultTerm(knex, tenant))?.id ?? null;
}

export async function resolveTenantDefaultPaymentTerms(knex: Knex, tenant: string): Promise<string> {
  return (await readTenantDefaultPaymentTerms(knex, tenant)) ?? DEFAULT_PAYMENT_TERMS;
}

export async function resolveAssignedTerm(knex: Knex, tenant: string, profile: unknown, client: unknown) {
  const profileTerm = await findPaymentTerm(knex, tenant, profile);
  if (profileTerm) return { term: profileTerm, source: 'profile' } as const;
  const clientTerm = await findPaymentTerm(knex, tenant, client);
  if (clientTerm) return { term: clientTerm, source: 'client' } as const;
  const fallback = await tenantDefaultTerm(knex, tenant);
  if (fallback) return { term: fallback, source: 'tenant' } as const;
  return { term: builtInTerms.find(term => term.id === DEFAULT_PAYMENT_TERMS)!, source: 'system' } as const;
}

/**
 * Lists unrecognised non-empty legacy `payment_terms` values stored on
 * `clients` and `client_billing_profiles` for a tenant.
 *
 * Excludes built-in keys and any existing `tenant_payment_terms` ID in the
 * tenant (both active and archived). Never reads `inventory_vendors`.
 */
export async function listUnrecognizedPaymentTerms(
  knex: Knex | Knex.Transaction,
  tenant: string,
): Promise<UnrecognizedPaymentTermSummary[]> {
  const [tenantTermRows, clientRows, profileRows] = await Promise.all([
    tenantDb(knex, tenant)
      .table('tenant_payment_terms')
      .select('payment_term_id') as Promise<Array<{ payment_term_id: string }>>,
    tenantDb(knex, tenant)
      .table('clients')
      .whereNotNull('payment_terms')
      .whereRaw("btrim(payment_terms) <> ''")
      .groupBy('payment_terms')
      .select('payment_terms')
      .count({ count: '*' }) as Promise<Array<{ payment_terms: string; count: string | number }>>,
    tenantDb(knex, tenant)
      .table('client_billing_profiles')
      .whereNotNull('payment_terms')
      .whereRaw("btrim(payment_terms) <> ''")
      .groupBy('payment_terms')
      .select('payment_terms')
      .count({ count: '*' }) as Promise<Array<{ payment_terms: string; count: string | number }>>,
  ]);

  const recognizedIds = new Set<string>([
    ...PAYMENT_TERMS,
    ...tenantTermRows.map(row => row.payment_term_id),
  ]);

  const countsByValue = new Map<string, { clientCount: number; billingProfileCount: number }>();
  for (const row of clientRows) {
    if (recognizedIds.has(row.payment_terms)) continue;
    const entry = countsByValue.get(row.payment_terms) ?? { clientCount: 0, billingProfileCount: 0 };
    entry.clientCount += Number(row.count ?? 0);
    countsByValue.set(row.payment_terms, entry);
  }
  for (const row of profileRows) {
    if (recognizedIds.has(row.payment_terms)) continue;
    const entry = countsByValue.get(row.payment_terms) ?? { clientCount: 0, billingProfileCount: 0 };
    entry.billingProfileCount += Number(row.count ?? 0);
    countsByValue.set(row.payment_terms, entry);
  }

  return Array.from(countsByValue.entries())
    .map(([value, counts]) => ({
      value,
      clientCount: counts.clientCount,
      billingProfileCount: counts.billingProfileCount,
    }))
    .sort((a, b) => {
      const totalDiff = (b.clientCount + b.billingProfileCount) - (a.clientCount + a.billingProfileCount);
      if (totalDiff !== 0) return totalDiff;
      return a.value < b.value ? -1 : a.value > b.value ? 1 : 0;
    });
}

/**
 * Atomically remaps an unrecognised legacy `payment_terms` value across
 * `clients` and `client_billing_profiles` for `tenant` to either an active
 * term ID (or built-in key) or `null` (inherit default).
 *
 * Rejects empty or already-recognised source values so valid term assignments
 * cannot be bulk-overwritten by mistake. Never modifies `invoices` or
 * `inventory_vendors`.
 */
export async function remapUnrecognizedPaymentTerm(
  trx: Knex | Knex.Transaction,
  tenant: string,
  legacyValue: string,
  targetTermIdOrNull: string | null,
): Promise<RemapUnrecognizedPaymentTermResult> {
  if (typeof legacyValue !== 'string' || legacyValue.trim().length === 0) {
    throw new InvalidLegacyPaymentTermError();
  }
  if (isPaymentTerms(legacyValue) || (await findPaymentTerm(trx, tenant, legacyValue)) !== null) {
    throw new InvalidLegacyPaymentTermError();
  }

  if (targetTermIdOrNull !== null) {
    if (typeof targetTermIdOrNull !== 'string' || targetTermIdOrNull.length === 0) {
      throw new InvalidPaymentTermError();
    }
    await assertPaymentTermAssignment(trx, tenant, targetTermIdOrNull);
  }

  const updatedClients = await tenantDb(trx, tenant)
    .table('clients')
    .where({ payment_terms: legacyValue })
    .update({
      payment_terms: targetTermIdOrNull,
      updated_at: trx.fn.now(),
    });

  const updatedBillingProfiles = await tenantDb(trx, tenant)
    .table('client_billing_profiles')
    .where({ payment_terms: legacyValue })
    .update({
      payment_terms: targetTermIdOrNull,
      updated_at: trx.fn.now(),
    });

  return {
    updatedClients: Number(updatedClients ?? 0),
    updatedBillingProfiles: Number(updatedBillingProfiles ?? 0),
  };
}
