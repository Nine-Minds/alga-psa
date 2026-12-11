import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { stripeTenantSecretName } from './stripeTenantConfig';

/**
 * Pre-upgrade audit for the removal of the platform Stripe fallback.
 *
 * Tenant payment operations now resolve only the tenant's own Stripe secret. A tenant loses payment
 * continuity when it still has Stripe payment activity (customer mappings, saved cards, auto-pay
 * enrollments or open payment links) but no enabled configuration whose secret can actually be read,
 * or when an enabled configuration points at a secret that is not there. The audit reads the secret
 * through the same secret provider the application uses, so a stale pointer is caught, and it never
 * returns secret values.
 */

export type StripeCredentialState =
  | 'ready'
  | 'no-config'
  | 'disabled'
  | 'no-credential-pointer'
  | 'missing-secret'
  | 'secret-read-error'
  | 'missing-publishable-key';

export interface StripePaymentActivity {
  customerMappings: number;
  activeSavedCards: number;
  enabledAutopayProfiles: number;
  openPaymentLinks: number;
}

export interface StripeContinuityTenantInput {
  tenant: string;
  activity: StripePaymentActivity;
  credentialState: StripeCredentialState;
}

export interface StripeContinuityFinding extends StripeContinuityTenantInput {
  /** Why the tenant will lose (or already lacks) tenant Stripe payments after the upgrade. */
  reasons: string[];
}

export interface StripeContinuityReport {
  generatedAt: string;
  tenantsExamined: number;
  ready: number;
  atRisk: StripeContinuityFinding[];
}

const EMPTY_ACTIVITY: StripePaymentActivity = { customerMappings: 0, activeSavedCards: 0, enabledAutopayProfiles: 0, openPaymentLinks: 0 };

/** An enabled configuration that cannot authenticate is a defect even with no activity yet. */
const ENABLED_BUT_UNUSABLE: ReadonlySet<StripeCredentialState> = new Set([
  'no-credential-pointer', 'missing-secret', 'secret-read-error', 'missing-publishable-key',
]);

const ACTIVITY_LABELS: Array<[keyof StripePaymentActivity, string]> = [
  ['customerMappings', 'Stripe customer mappings'],
  ['activeSavedCards', 'active saved Stripe cards'],
  ['enabledAutopayProfiles', 'enabled auto-pay profiles'],
  ['openPaymentLinks', 'open Stripe payment links'],
];

export function classifyStripeContinuity(inputs: StripeContinuityTenantInput[], generatedAt: Date): StripeContinuityReport {
  const atRisk: StripeContinuityFinding[] = [];
  let ready = 0;
  for (const input of inputs) {
    if (input.credentialState === 'ready') { ready += 1; continue; }
    const activity = ACTIVITY_LABELS.filter(([key]) => input.activity[key] > 0)
      .map(([key, label]) => `${input.activity[key]} ${label}`);
    if (activity.length === 0 && !ENABLED_BUT_UNUSABLE.has(input.credentialState)) continue;
    atRisk.push({ ...input, reasons: [`credential state: ${input.credentialState}`, ...activity] });
  }
  atRisk.sort((a, b) => a.tenant.localeCompare(b.tenant));
  return { generatedAt: generatedAt.toISOString(), tenantsExamined: inputs.length, ready, atRisk };
}

export interface TenantSecretReader {
  getTenantSecret(tenant: string, name: string): Promise<string | null | undefined>;
}

interface StripeConfigRow {
  tenant: string;
  is_enabled: boolean;
  credentials_vault_path: string | null;
  configuration: Record<string, unknown> | null;
}

async function resolveCredentialState(rows: StripeConfigRow[], secrets: TenantSecretReader): Promise<StripeCredentialState> {
  const enabled = rows.find((row) => row.is_enabled);
  if (!enabled) return rows.length > 0 ? 'disabled' : 'no-config';
  if (!enabled.credentials_vault_path) return 'no-credential-pointer';
  let secret: string | null | undefined;
  try {
    secret = await secrets.getTenantSecret(enabled.tenant, stripeTenantSecretName(enabled.configuration ?? undefined));
  } catch {
    return 'secret-read-error';
  }
  if (!secret || !secret.trim()) return 'missing-secret';
  const publishable = enabled.configuration?.publishable_key;
  if (typeof publishable !== 'string' || !publishable.trim()) return 'missing-publishable-key';
  return 'ready';
}

/** Reads every tenant's Stripe activity and credential availability. Operator-only: cross-tenant by design. */
export async function auditStripeFallbackContinuity(
  adminKnex: Knex,
  secrets: TenantSecretReader,
  now: Date = new Date(),
): Promise<StripeContinuityReport> {
  const db = tenantDb(adminKnex, '__stripe_fallback_continuity_audit__');
  const reason = 'operator pre-upgrade audit of Stripe fallback dependence across tenants';
  const count = async (table: string, where: (q: Knex.QueryBuilder) => Knex.QueryBuilder) =>
    (await where(db.unscoped(table, reason).select('tenant').count<{ tenant: string; count: string }[]>('* as count')).groupBy('tenant')) as Array<{ tenant: string; count: string }>;

  // Sequential on purpose: the caller may pass a transaction, which is a single connection.
  const mappings = await count('client_payment_customers', (q) => q.where({ provider_type: 'stripe' }));
  const cards = await count('payment_methods', (q) => q.where({ provider_type: 'stripe', is_deleted: false, status: 'active' }));
  const autopay = await count('billing_profile_autopay', (q) => q.where({ is_enabled: true }));
  const links = await count('invoice_payment_links', (q) => q.where({ provider_type: 'stripe', status: 'active' })
    .andWhere((inner) => inner.whereNull('expires_at').orWhere('expires_at', '>', now)));
  const configs = await db.unscoped<StripeConfigRow>('payment_provider_configs', reason)
    .select('tenant', 'is_enabled', 'credentials_vault_path', 'configuration').where({ provider_type: 'stripe' });

  const activity = new Map<string, StripePaymentActivity>();
  const add = (rows: Array<{ tenant: string; count: string }>, key: keyof StripePaymentActivity) => {
    for (const row of rows) {
      const current = activity.get(row.tenant) ?? { ...EMPTY_ACTIVITY };
      current[key] = Number(row.count);
      activity.set(row.tenant, current);
    }
  };
  add(mappings, 'customerMappings');
  add(cards, 'activeSavedCards');
  add(autopay, 'enabledAutopayProfiles');
  add(links, 'openPaymentLinks');

  const configsByTenant = new Map<string, StripeConfigRow[]>();
  for (const row of configs as StripeConfigRow[]) configsByTenant.set(row.tenant, [...(configsByTenant.get(row.tenant) ?? []), row]);

  const tenants = [...new Set([...activity.keys(), ...configsByTenant.keys()])];
  const inputs: StripeContinuityTenantInput[] = [];
  for (const tenant of tenants) {
    inputs.push({
      tenant,
      activity: activity.get(tenant) ?? { ...EMPTY_ACTIVITY },
      credentialState: await resolveCredentialState(configsByTenant.get(tenant) ?? [], secrets),
    });
  }
  return classifyStripeContinuity(inputs, now);
}
