import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { DEFAULT_PAYMENT_TERMS } from './paymentPreferences';
import { builtInTerms, paymentTermIdSchema, paymentTermRuleSchema, type PaymentTerm } from './paymentTermRules';

function fromRow(row: Record<string, any>): PaymentTerm {
  return {
    id: row.payment_term_id, name: row.name, active: row.is_active,
    rule: paymentTermRuleSchema.parse(row),
  };
}

export async function listPaymentTerms(knex: Knex, tenant: string, includeArchived = false): Promise<PaymentTerm[]> {
  const query = tenantDb(knex, tenant).table('tenant_payment_terms');
  if (!includeArchived) query.where({ is_active: true });
  const rows = await query.orderBy('name');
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
