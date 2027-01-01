import { describe, expect, it, vi } from 'vitest';
import { auditStripeFallbackContinuity, classifyStripeContinuity } from '../../../lib/payments/stripeFallbackContinuityAudit';

vi.mock('@alga-psa/db', () => ({
  tenantDb: (knex: any) => ({ unscoped: (table: string, reason: string) => { if (!reason) throw new Error('reason'); return knex(table); } }),
}));

const NOW = new Date('2026-12-11T00:00:00Z');
const none = { customerMappings: 0, activeSavedCards: 0, enabledAutopayProfiles: 0, openPaymentLinks: 0 };

/**
 * Minimal query-builder fake over in-memory rows: supports where(obj), where(col,'>',value),
 * whereNull/orWhere groups, select, count, groupBy — the subset the audit issues.
 */
function fakeKnex(tables: Record<string, Array<Record<string, any>>>) {
  return (table: string) => {
    let rows = [...(tables[table] ?? [])];
    let grouped = false;
    const builder: any = {
      select: () => builder,
      count: () => { grouped = true; return builder; },
      where: (arg: any, op?: string, value?: any) => {
        rows = typeof arg === 'object' ? rows.filter((r) => Object.entries(arg).every(([k, v]) => r[k] === v)) : rows.filter((r) => op === '>' && r[arg] > value);
        return builder;
      },
      andWhere: (group: (q: any) => any) => {
        const tests: Array<(r: any) => boolean> = [];
        const q: any = { whereNull: (c: string) => { tests.push((r) => r[c] == null); return q; }, orWhere: (c: string, _op: string, v: any) => { tests.push((r) => r[c] > v); return q; } };
        group(q);
        rows = rows.filter((r) => tests.some((t) => t(r)));
        return builder;
      },
      groupBy: () => builder,
      then: (resolve: any, reject: any) => {
        const result = grouped
          ? Object.entries(rows.reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.tenant]: (acc[r.tenant] ?? 0) + 1 }), {}))
            .map(([tenant, count]) => ({ tenant, count: String(count) }))
          : rows;
        return Promise.resolve(result).then(resolve, reject);
      },
    };
    return builder;
  };
}

const config = (tenant: string, extra: Record<string, any> = {}) => ({
  tenant, provider_type: 'stripe', is_enabled: true, credentials_vault_path: `tenant/${tenant}/stripe_payment_secret_key`,
  configuration: { publishable_key: 'pk_test_x' }, ...extra,
});

describe('Stripe fallback continuity audit', () => {
  it('flags an enabled configuration whose tenant secret is absent, even when its pointer is set and it has no activity', async () => {
    const knex = fakeKnex({ payment_provider_configs: [config('t-missing-secret'), config('t-ready')] });
    const secrets = { getTenantSecret: vi.fn(async (tenant: string) => (tenant === 't-ready' ? 'sk_test_ready' : null)) };
    const report = await auditStripeFallbackContinuity(knex as any, secrets, NOW);
    expect(report.ready).toBe(1);
    expect(report.atRisk).toEqual([expect.objectContaining({ tenant: 't-missing-secret', credentialState: 'missing-secret' })]);
  });

  it('flags a tenant whose only Stripe activity is an open payment link, but not an expired or completed one', async () => {
    const link = (tenant: string, extra: Record<string, any>) => ({ tenant, provider_type: 'stripe', status: 'active', expires_at: null, ...extra });
    const knex = fakeKnex({
      invoice_payment_links: [
        link('t-open-link', { expires_at: new Date('2026-12-20T00:00:00Z') }),
        link('t-expired-link', { expires_at: new Date('2026-12-01T00:00:00Z') }),
        link('t-completed-link', { status: 'completed' }),
      ],
    });
    const report = await auditStripeFallbackContinuity(knex as any, { getTenantSecret: vi.fn() }, NOW);
    expect(report.atRisk.map((f) => f.tenant)).toEqual(['t-open-link']);
    expect(report.atRisk[0]).toMatchObject({ credentialState: 'no-config', activity: { ...none, openPaymentLinks: 1 } });
  });

  it('reads the configured staged secret name and counts mappings, active cards and enabled auto-pay per tenant', async () => {
    const knex = fakeKnex({
      payment_provider_configs: [config('t-staged', { configuration: { publishable_key: 'pk', stripe_secret_key_name: 'stripe_payment_secret_key_abc' } }),
        config('t-disabled', { is_enabled: false })],
      client_payment_customers: [{ tenant: 't-disabled', provider_type: 'stripe' }, { tenant: 't-disabled', provider_type: 'stripe' }],
      payment_methods: [{ tenant: 't-disabled', provider_type: 'stripe', is_deleted: false, status: 'active' },
        { tenant: 't-disabled', provider_type: 'stripe', is_deleted: true, status: 'active' }],
      billing_profile_autopay: [{ tenant: 't-disabled', is_enabled: true }, { tenant: 't-staged', is_enabled: true }],
    });
    const secrets = { getTenantSecret: vi.fn(async (_t: string, name: string) => (name === 'stripe_payment_secret_key_abc' ? 'sk_test' : null)) };
    const report = await auditStripeFallbackContinuity(knex as any, secrets, NOW);
    expect(secrets.getTenantSecret).toHaveBeenCalledWith('t-staged', 'stripe_payment_secret_key_abc');
    expect(report.ready).toBe(1);
    expect(report.atRisk).toEqual([expect.objectContaining({
      tenant: 't-disabled', credentialState: 'disabled',
      activity: { customerMappings: 2, activeSavedCards: 1, enabledAutopayProfiles: 1, openPaymentLinks: 0 },
    })]);
  });

  it('treats unreadable secrets and missing publishable keys as unusable, and ignores inactive tenants without configs', () => {
    const report = classifyStripeContinuity([
      { tenant: 'a', activity: none, credentialState: 'secret-read-error' },
      { tenant: 'b', activity: none, credentialState: 'missing-publishable-key' },
      { tenant: 'c', activity: none, credentialState: 'disabled' },
      { tenant: 'd', activity: none, credentialState: 'no-credential-pointer' },
    ], NOW);
    expect(report.atRisk.map((f) => f.tenant)).toEqual(['a', 'b', 'd']);
  });

  it('distinguishes readable credentials from exclusive, binding-consistent accounts', async () => {
    const tenants = ['verified', 'platform', 'shared1', 'shared2', 'mismatch', 'denied', 'no-id', 'offline'];
    const knex = fakeKnex({ payment_provider_configs: tenants.map((tenant) => config(tenant, {
      configuration: { publishable_key: 'pk', ...(tenant === 'verified' && { stripe_account_id: 'acct_verified' }),
        ...(tenant === 'mismatch' && { stripe_account_id: 'acct_previous', stripe_credential_fingerprint: 'old' }) },
    })) });
    const report = await auditStripeFallbackContinuity(knex as any, { getTenantSecret: async (tenant) => tenant }, NOW, {
      platformAccountId: 'acct_platform',
      lookupAccount: async (key) => {
        if (key === 'denied') throw Object.assign(new Error('denied'), { statusCode: 403 });
        if (key === 'offline') throw new Error('offline');
        if (key === 'no-id') return undefined;
        return key.startsWith('shared') ? 'acct_shared' : `acct_${key}`;
      },
    });
    expect(report.ready).toBe(8);
    expect(report.accountVerification).toMatchObject({
      enabled: 8, readable: 8, identitiesRetrieved: 5, distinctAccounts: 4, matchingBindings: 1, verified: 1,
      issues: { 'platform-account': 1, 'shared-account': 2, 'binding-mismatch': 1, 'credential-fingerprint-mismatch': 1,
        'account-lookup-denied': 1, 'account-identity-unavailable': 1, 'account-lookup-failed': 1 },
    });
    expect(JSON.stringify(report)).not.toContain('acct_');
  });

  it('reports unresolved platform exclusion even when the tenant account lookup succeeds', async () => {
    const knex = fakeKnex({ payment_provider_configs: [config('tenant')] });
    const report = await auditStripeFallbackContinuity(knex as any, { getTenantSecret: async () => 'key' }, NOW, {
      lookupAccount: async () => 'acct_tenant',
    });
    expect(report.accountVerification).toMatchObject({
      readable: 1, identitiesRetrieved: 1, verified: 0, issues: { 'platform-identity-unavailable': 1 },
    });
  });

  it('accepts a missing platform account ID only where the installation does not require it', async () => {
    const knex = fakeKnex({ payment_provider_configs: [config('tenant')] });
    const report = await auditStripeFallbackContinuity(knex as any, { getTenantSecret: async () => 'key' }, NOW, {
      platformAccountRequired: false,
      lookupAccount: async () => 'acct_tenant',
    });
    expect(report.accountVerification).toMatchObject({ verified: 1, issues: {} });
  });

  it('reports a fully ready population as having no tenants at risk', () => {
    expect(classifyStripeContinuity([{ tenant: 'a', activity: { ...none, activeSavedCards: 3 }, credentialState: 'ready' }], NOW))
      .toMatchObject({ tenantsExamined: 1, ready: 1, atRisk: [] });
  });
});
