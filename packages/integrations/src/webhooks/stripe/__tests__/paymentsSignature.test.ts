import { describe, it, expect } from 'vitest';
import Stripe from 'stripe';
import {
  peekTenantId,
  resolveSignatureCandidates,
  verifyStripeSignature,
} from '../paymentsSignature';

const TENANT = '0ad8e710-13bc-4e01-a6ca-3f8992978ae8';
const TENANT_SECRET = 'whsec_tenant_endpoint_secret';
const PLATFORM_SECRET = 'whsec_platform_endpoint_secret';

function payload(metadata: Record<string, string> = {}): string {
  return JSON.stringify({
    id: 'evt_test',
    object: 'event',
    type: 'checkout.session.completed',
    data: { object: { id: 'cs_test', object: 'checkout.session', metadata } },
  });
}

function sign(body: string, secret: string): string {
  return Stripe.webhooks.generateTestHeaderString({ payload: body, secret });
}

describe('peekTenantId', () => {
  it('reads tenant_id from unverified metadata', () => {
    expect(peekTenantId(payload({ tenant_id: TENANT }))).toBe(TENANT);
  });

  it('returns null for missing metadata or malformed JSON', () => {
    expect(peekTenantId(payload())).toBeNull();
    expect(peekTenantId('not json')).toBeNull();
    expect(peekTenantId('{}')).toBeNull();
  });
});

const TENANT_B = '5b3f0f5e-7a7e-4c3e-9d0b-1f0a1c2d3e4f';
const B_SECRET = 'whsec_tenant_b';
const PUBLISHED = 'stripe_payment_webhook_secret_aa-bb';
const PUBLISHED_B = 'stripe_payment_webhook_secret_cc-dd';

function provider(opts: { tenants?: Record<string, Record<string, string>>; app?: Record<string, string> }) {
  return {
    getAppSecret: async (name: string) => opts.app?.[name],
    getTenantSecret: async (tenantId: string, name: string) => opts.tenants?.[tenantId]?.[name],
  };
}

describe('resolveSignatureCandidates', () => {
  const secrets = provider({
    tenants: {
      [TENANT]: { [PUBLISHED]: TENANT_SECRET, stripe_payment_webhook_secret: 'whsec_obsolete' },
      [TENANT_B]: { [PUBLISHED_B]: B_SECRET },
    },
    app: { stripe_payment_webhook_secret: PLATFORM_SECRET, stripe_webhook_secret: 'whsec_saas' },
  });
  const a = { tenantId: TENANT, secretName: PUBLISHED };
  const b = { tenantId: TENANT_B, secretName: PUBLISHED_B };

  it('route connection: only its published secret, never an obsolete or platform one', async () => {
    expect(await resolveSignatureCandidates(secrets, { routeConnection: a })).toEqual([
      { source: 'route-tenant', tenantId: TENANT, secret: TENANT_SECRET },
    ]);
  });

  it('legacy: hint first, then every enabled connection, then platform', async () => {
    const c = await resolveSignatureCandidates(secrets, { payloadTenantHint: TENANT_B, connections: [a, b] });
    expect(c.map((x) => [x.source, x.tenantId, x.secret])).toEqual([
      ['hint-tenant', TENANT_B, B_SECRET],
      ['tenant', TENANT, TENANT_SECRET],
      ['platform', null, PLATFORM_SECRET],
    ]);
  });

  it('never reads a secret for a hint tenant without an enabled connection', async () => {
    const c = await resolveSignatureCandidates(secrets, { payloadTenantHint: TENANT_B, connections: [a] });
    expect(c.map((x) => x.tenantId)).toEqual([TENANT, null]);
  });

  it('skips connections that publish no secret', async () => {
    expect(await resolveSignatureCandidates(secrets, { routeConnection: { tenantId: TENANT } })).toEqual([]);
  });

  it('accepts only the dedicated platform payment secret', async () => {
    expect(await resolveSignatureCandidates(provider({ app: { stripe_webhook_secret: 'whsec_saas' } }), {})).toEqual([]);
  });
});

describe('verifyStripeSignature', () => {
  const cands = [
    { source: 'tenant' as const, tenantId: TENANT, secret: TENANT_SECRET },
    { source: 'platform' as const, tenantId: null, secret: PLATFORM_SECRET },
  ];

  it('verifies an untagged event for the signing tenant', () => {
    const body = payload();
    const r = verifyStripeSignature(body, sign(body, TENANT_SECRET), cands);
    expect(r).toMatchObject({ kind: 'verified', tenantId: TENANT, secretSource: 'tenant' });
  });

  it('verifies a platform-signed event with null tenant', () => {
    const body = payload();
    expect(verifyStripeSignature(body, sign(body, PLATFORM_SECRET), cands)).toMatchObject({ kind: 'verified', tenantId: null, secretSource: 'platform' });
  });

  it('ignores a payload tagged with a different tenant than the verified one', () => {
    const body = payload({ tenant_id: TENANT_B });
    expect(verifyStripeSignature(body, sign(body, TENANT_SECRET), cands)).toMatchObject({ kind: 'ignored', tenantId: TENANT, reason: 'tenant_mismatch' });
  });

  it('returns invalid for unknown secret or tampered signature', () => {
    const body = payload({ tenant_id: TENANT });
    expect(verifyStripeSignature(body, sign(body, 'whsec_other'), cands)).toEqual({ kind: 'invalid' });
    expect(verifyStripeSignature(body, 't=1,v1=deadbeef', cands)).toEqual({ kind: 'invalid' });
  });
});
