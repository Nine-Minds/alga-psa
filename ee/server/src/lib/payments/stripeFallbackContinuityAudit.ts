import { createHash } from 'node:crypto';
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

export type StripeAccountIssue =
  | 'account-lookup-denied'
  | 'account-lookup-failed'
  | 'account-identity-unavailable'
  | 'platform-identity-unavailable'
  | 'platform-account'
  | 'shared-account'
  | 'binding-mismatch'
  | 'credential-fingerprint-mismatch';

export interface StripeAccountVerification {
  enabled: number;
  readable: number;
  identitiesRetrieved: number;
  distinctAccounts: number;
  matchingBindings: number;
  unbound: number;
  verified: number;
  issues: Partial<Record<StripeAccountIssue, number>>;
  exceptions: Array<{ tenant: string; activity: StripePaymentActivity; issues: StripeAccountIssue[] }>;
}

export interface StripeAccountAuditOptions {
  platformAccountId?: string;
  /** False only where tenant Stripe works without a platform account id (`isPlatformStripeAccountIdRequired`). */
  platformAccountRequired?: boolean;
  lookupAccount: (secret: string) => Promise<string | undefined>;
}

export interface StripeContinuityReport {
  generatedAt: string;
  tenantsExamined: number;
  /** Enabled configurations with readable credentials and a publishable key. */
  ready: number;
  accountVerification?: StripeAccountVerification;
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
  provider_type: string;
  is_enabled: boolean;
  credentials_vault_path: string | null;
  configuration: Record<string, unknown> | null;
}

async function resolveCredentialState(
  rows: StripeConfigRow[], secrets: TenantSecretReader,
): Promise<{ state: StripeCredentialState; enabled?: StripeConfigRow; secret?: string }> {
  const enabled = rows.find((row) => row.is_enabled);
  if (!enabled) return { state: rows.length > 0 ? 'disabled' : 'no-config' };
  if (!enabled.credentials_vault_path) return { state: 'no-credential-pointer', enabled };
  let secret: string | null | undefined;
  try {
    secret = await secrets.getTenantSecret(enabled.tenant, stripeTenantSecretName(enabled.configuration ?? undefined));
  } catch {
    return { state: 'secret-read-error', enabled };
  }
  if (!secret || !secret.trim()) return { state: 'missing-secret', enabled };
  const publishable = enabled.configuration?.publishable_key;
  const state = typeof publishable === 'string' && publishable.trim() ? 'ready' : 'missing-publishable-key';
  return { state, enabled, secret };
}

async function verifyAuditAccount(secret: string, config: StripeConfigRow, options: StripeAccountAuditOptions) {
  const issues: StripeAccountIssue[] = [];
  let accountId: string | undefined;
  try {
    const id = await options.lookupAccount(secret);
    if (id && /^acct_[A-Za-z0-9_]+$/.test(id)) accountId = id;
    else issues.push('account-identity-unavailable');
  } catch (error) {
    const status = (error as { statusCode?: number } | null)?.statusCode;
    issues.push(status === 401 || status === 403 ? 'account-lookup-denied' : 'account-lookup-failed');
  }
  if (!options.platformAccountId) {
    if (options.platformAccountRequired !== false) issues.push('platform-identity-unavailable');
  } else if (accountId === options.platformAccountId) issues.push('platform-account');
  const bound = config.configuration?.stripe_account_id;
  if (bound && accountId && bound !== accountId) issues.push('binding-mismatch');
  const fingerprint = config.configuration?.stripe_credential_fingerprint;
  if (fingerprint && fingerprint !== createHash('sha256').update(secret).digest('hex')) {
    issues.push('credential-fingerprint-mismatch');
  }
  return { tenant: config.tenant, accountId, bound, issues };
}

/** Reads every tenant's Stripe activity and credential availability. Operator-only: cross-tenant by design. */
export async function auditStripeFallbackContinuity(
  adminKnex: Knex,
  secrets: TenantSecretReader,
  now: Date = new Date(),
  accountOptions?: StripeAccountAuditOptions,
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
  const accounts: Awaited<ReturnType<typeof verifyAuditAccount>>[] = [];
  const verification: StripeAccountVerification = {
    enabled: 0, readable: 0, identitiesRetrieved: 0, distinctAccounts: 0, matchingBindings: 0,
    unbound: 0, verified: 0, issues: {}, exceptions: [],
  };
  for (const tenant of tenants) {
    const { state, enabled, secret } = await resolveCredentialState(configsByTenant.get(tenant) ?? [], secrets);
    inputs.push({ tenant, activity: activity.get(tenant) ?? { ...EMPTY_ACTIVITY }, credentialState: state });
    if (enabled && accountOptions) {
      verification.enabled++;
      if (secret) accounts.push(await verifyAuditAccount(secret, enabled, accountOptions));
    }
  }
  const report = classifyStripeContinuity(inputs, now);
  if (!accountOptions) return report;

  verification.readable = accounts.length;
  const accountCounts = new Map<string, number>();
  for (const { accountId } of accounts) {
    if (accountId) accountCounts.set(accountId, (accountCounts.get(accountId) ?? 0) + 1);
  }
  verification.distinctAccounts = accountCounts.size;
  for (const { tenant, accountId, bound, issues } of accounts) {
    if (accountId) {
      verification.identitiesRetrieved++;
      if (!bound) verification.unbound++;
      else if (bound === accountId) verification.matchingBindings++;
      if ((accountCounts.get(accountId) ?? 0) > 1) issues.push('shared-account');
    }
    if (issues.length === 0) {
      verification.verified++;
    } else {
      verification.exceptions.push({ tenant, activity: activity.get(tenant) ?? { ...EMPTY_ACTIVITY }, issues });
      for (const issue of issues) verification.issues[issue] = (verification.issues[issue] ?? 0) + 1;
    }
  }
  return { ...report, accountVerification: verification };
}
