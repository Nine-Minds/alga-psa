import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Stripe from 'stripe';
import type { WebhookProcessingResult } from '@alga-psa/types';

const A = '0ad8e710-13bc-4e01-a6ca-3f8992978ae8';
const B = '5b3f0f5e-7a7e-4c3e-9d0b-1f0a1c2d3e4f';
const SECRETS: Record<string, string> = { [A]: 'whsec_a', [B]: 'whsec_b' };
/** Each tenant publishes its own uniquely named secret; the old fixed name holds a stale value. */
const PUBLISHED: Record<string, string> = {
  [A]: 'stripe_payment_webhook_secret_aaaa-1111', [B]: 'stripe_payment_webhook_secret_bbbb-2222',
};
const STALE = 'whsec_stale';
const connection = (tenantId: string) => ({ tenantId, secretName: PUBLISHED[tenantId] });
const provider = vi.hoisted(() => ({ accountId: 'acct_a', verifies: true, signatureOk: true }));
const PLATFORM = 'whsec_platform';

const enabled = new Set<string>([A, B]);
const processWebhookEvent = vi.fn(async (): Promise<WebhookProcessingResult> => ({
  success: true,
  paymentRecorded: false,
}));
const createdFor: string[] = [];
const migrate = vi.fn(async (_t: string) => {});

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: vi.fn(async () => ({
    getAppSecret: async (n: string) => (n === 'stripe_payment_webhook_secret' ? PLATFORM : undefined),
    getTenantSecret: async (t: string, name: string) => (name === PUBLISHED[t] ? SECRETS[t] : STALE),
  })),
}));
vi.mock('../paymentsTenants', () => ({
  listEnabledStripeConnections: async () => [...enabled].map(connection),
  findEnabledStripeConnection: async (t: string) => (enabled.has(t) ? connection(t) : null),
}));
vi.mock('@alga-psa/db', () => ({ tenantDb: vi.fn() }));
vi.mock('@enterprise/lib/payments', () => ({
  PaymentService: { create: async (t: string) => { createdFor.push(t); return { processWebhookEvent }; } },
  migrateStripeWebhookEndpointOnDemand: (t: string) => migrate(t),
  createStripePaymentProvider: () => ({
    getVerifiedAccountId: async () => {
      if (!provider.verifies) throw new Error('stripe-import/account-mismatch');
      return provider.accountId;
    },
    verifyWebhookSignature: () => provider.signatureOk,
    parseWebhookEvent: (p: string) => JSON.parse(p),
  }),
}));

import { POST as legacyPOST } from '../payments';
import { POST as tenantPOST } from '../paymentsTenantRoute';

function body(metadata: Record<string, string> = {}, type = 'payment_intent.succeeded') {
  return JSON.stringify({ id: 'evt_1', object: 'event', type, data: { object: { id: 'pi_1', metadata } } });
}
function req(raw: string, secret: string | null, header?: string): any {
  const sig = header ?? (secret ? Stripe.webhooks.generateTestHeaderString({ payload: raw, secret }) : null);
  return { text: async () => raw, headers: { get: (n: string) => (n.toLowerCase() === 'stripe-signature' ? sig : null) } };
}
const tenantCtx = (t: string) => ({ params: Promise.resolve({ tenantId: t }) });

describe('Stripe payments webhook routes', () => {
  const prev = process.env.NEXT_PUBLIC_EDITION;
  beforeEach(() => {
    process.env.NEXT_PUBLIC_EDITION = 'enterprise';
    processWebhookEvent.mockClear();
    migrate.mockReset(); migrate.mockImplementation(async () => {});
    createdFor.length = 0;
    Object.assign(provider, { accountId: 'acct_a', verifies: true, signatureOk: true });
    enabled.clear(); enabled.add(A); enabled.add(B);
  });
  afterEach(() => { if (prev === undefined) delete process.env.NEXT_PUBLIC_EDITION; else process.env.NEXT_PUBLIC_EDITION = prev; });

  it('untagged event signed by A is dispatched to A on the tenant route', async () => {
    const raw = body();
    const res = await tenantPOST(req(raw, SECRETS[A]), tenantCtx(A));
    expect(res.status).toBe(200);
    expect(createdFor).toEqual([A]);
  });

  it('untagged event signed by A is dispatched to A on the legacy route', async () => {
    const res = await legacyPOST(req(body(), SECRETS[A]));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ processed: true });
    expect(createdFor).toEqual([A]);
  });

  it('a duplicate settlement (handled, nothing newly recorded) answers processed:true', async () => {
    // Stripe sends payment_intent.succeeded and checkout.session.completed for the
    // same payment; the second is a no-op success and must not read as a failure
    // in the MSP's Stripe dashboard (alga-2026-0003329).
    processWebhookEvent.mockResolvedValueOnce({ success: true, paymentRecorded: false });
    const res = await legacyPOST(req(body(), SECRETS[A]));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ received: true, processed: true, paymentRecorded: false });
  });

  describe.each(['legacy', 'tenant'])('%s route processing outcomes', (route) => {
    const deliver = (type: string) => {
      const raw = body({}, type);
      return route === 'legacy'
        ? legacyPOST(req(raw, SECRETS[A]))
        : tenantPOST(req(raw, SECRETS[A]), tenantCtx(A));
    };

    it.each(['checkout.session.expired', 'payment_intent.succeeded'])('acknowledges an ordinary %s failure', async (type) => {
      processWebhookEvent.mockResolvedValueOnce({ success: false, error: 'Synthetic processing failure' });
      const response = await deliver(type);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ received: true, processed: false, error: 'Processing failed (logged)' });
    });

    it('requests redelivery while processing reports an unresolved protected expiration', async () => {
      processWebhookEvent.mockResolvedValueOnce({ success: false, retryDelivery: true });
      const uncertain = await deliver('checkout.session.expired');
      expect(uncertain.status).toBe(503);
      expect(await uncertain.json()).toMatchObject({ received: true, processed: false });
      const resolved = await deliver('checkout.session.expired');
      expect(resolved.status).toBe(200);
      const duplicate = await deliver('checkout.session.expired');
      expect(duplicate.status).toBe(200);
      expect(await duplicate.json()).toMatchObject({ received: true, processed: true, paymentRecorded: false });
      expect(await resolved.json()).toMatchObject({ received: true, processed: true });
    });
  });

  it('a genuinely rejected event still answers processed:false with 200', async () => {
    processWebhookEvent.mockResolvedValueOnce({
      success: false,
      error: 'Cannot accept payment for invoice with status: cancelled',
    });
    const res = await legacyPOST(req(body(), SECRETS[A]));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ received: true, processed: false, error: 'Processing failed (logged)' });
  });

  it('asks Stripe to retry a failed ACH delivery and acknowledges it after recovery', async () => {
    processWebhookEvent.mockResolvedValueOnce({ success: false, paymentRecorded: false });
    const raw = JSON.stringify({
      id: 'evt_bank', object: 'event', type: 'charge.failed',
      data: { object: { id: 'ch_bank', payment_method_details: { type: 'us_bank_account' } } },
    });
    const first = await tenantPOST(req(raw, SECRETS[A]), tenantCtx(A));
    expect(first.status).toBe(503);
    const retry = await tenantPOST(req(raw, SECRETS[A]), tenantCtx(A));
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ processed: true });
  });

  it.each(['legacy', 'tenant'])('requests redelivery of an unresolved async Checkout failure on the %s route', async (route) => {
    processWebhookEvent.mockResolvedValueOnce({ success: false, paymentRecorded: false });
    const request = req(body({ tenant_id: A }, 'checkout.session.async_payment_failed'), SECRETS[A]);
    const response = route === 'legacy' ? await legacyPOST(request) : await tenantPOST(request, tenantCtx(A));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ received: true, processed: false });
  });

  it.each([
    ['legacy', 'checkout.session.expired'],
    ['tenant', 'checkout.session.expired'],
    ['legacy', 'charge.refunded'],
    ['tenant', 'charge.refunded'],
  ])('requests redelivery for a retryable %s delivery of %s', async (route, type) => {
    processWebhookEvent.mockResolvedValueOnce({ success: false, retryable: true });
    const request = req(body({ tenant_id: A }, type), SECRETS[A]);
    const response = route === 'legacy' ? await legacyPOST(request) : await tenantPOST(request, tenantCtx(A));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ received: true, processed: false });
  });

  it('payload tagged B signed with A secret: 200 ignored, nothing dispatched (both routes)', async () => {
    const raw = body({ tenant_id: B });
    for (const res of [await legacyPOST(req(raw, SECRETS[A])), await tenantPOST(req(raw, SECRETS[A]), tenantCtx(A))]) {
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ status: 'ignored', processed: false });
    }
    expect(createdFor).toEqual([]);
  });

  it('tampered signature: 401 with no candidate details', async () => {
    const res = await legacyPOST(req(body(), null, 't=1,v1=deadbeef'));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Invalid signature' });
    const res2 = await tenantPOST(req(body(), null, 't=1,v1=deadbeef'), tenantCtx(A));
    expect(res2.status).toBe(401);
    expect(await res2.json()).toEqual({ error: 'Invalid signature' });
  });

  it('tenant route does not accept another tenant\'s or the platform secret', async () => {
    expect((await tenantPOST(req(body(), SECRETS[B]), tenantCtx(A))).status).toBe(401);
    expect((await tenantPOST(req(body(), PLATFORM), tenantCtx(A))).status).toBe(401);
  });

  it('tenant route: unknown or disabled tenant is 404', async () => {
    expect((await tenantPOST(req(body(), SECRETS[A]), tenantCtx('not-a-tenant'))).status).toBe(404);
    enabled.delete(A);
    expect((await tenantPOST(req(body(), SECRETS[A]), tenantCtx(A))).status).toBe(404);
  });

  it('legacy route: platform-signed untagged non-license event is acked and ignored', async () => {
    const res = await legacyPOST(req(body(), PLATFORM));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'ignored' });
    expect(createdFor).toEqual([]);
  });

  it('legacy route: platform-signed tenant-tagged event is acked and never dispatched', async () => {
    const res = await legacyPOST(req(body({ tenant_id: B }), PLATFORM));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'ignored', processed: false, reason: 'platform_event' });
    expect(createdFor).toEqual([]);
  });

  describe('published secrets and the active connection', () => {
    const routes = [
      ['legacy', (r: any) => legacyPOST(r)],
      ['tenant', (r: any) => tenantPOST(r, tenantCtx(A))],
    ] as const;

    it.each(routes)('%s route: dispatches with the uniquely named published secret, not the fixed name', async (_route, post) => {
      expect((await post(req(body(), STALE))).status).toBe(401);
      const res = await post(req(body(), SECRETS[A]));
      expect(await res.json()).toMatchObject({ processed: true });
      expect(createdFor).toEqual([A]);
    });

    it.each(routes)('%s route: 503 and no dispatch when the connection does not verify', async (_route, post) => {
      provider.verifies = false;
      expect((await post(req(body(), SECRETS[A]))).status).toBe(503);
      expect(createdFor).toEqual([]);
    });

    it.each(routes)('%s route: 401 when the secret was replaced before dispatch', async (_route, post) => {
      provider.signatureOk = false;
      expect((await post(req(body(), SECRETS[A]))).status).toBe(401);
      expect(createdFor).toEqual([]);
    });

    it.each(routes)('%s route: ignores an event for another account and accepts the bound one', async (_route, post) => {
      const event = (account: string) => JSON.stringify({ ...JSON.parse(body()), account });
      const other = await post(req(event('acct_other'), SECRETS[A]));
      expect(other.status).toBe(200);
      expect(await other.json()).toMatchObject({ status: 'ignored', reason: 'account_mismatch' });
      expect(createdFor).toEqual([]);
      expect(await (await post(req(event('acct_a'), SECRETS[A]))).json()).toMatchObject({ processed: true });
    });
  });

  it('legacy route: platform-signed license order is still routed to the license handler', async () => {
    const raw = JSON.stringify({
      id: 'evt_lic', object: 'event', type: 'checkout.session.completed',
      data: { object: { id: 'cs_1', metadata: { is_license_order: 'true' } } },
    });
    const res = await legacyPOST(req(raw, PLATFORM));
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json).toMatchObject({ purpose: 'license_order' });
    expect(createdFor).toEqual([]);
  });

  it('verified but malformed event is 400', async () => {
    const raw = JSON.stringify({ id: 'evt_x', object: 'event' });
    expect((await legacyPOST(req(raw, SECRETS[A]))).status).toBe(400);
  });

  describe('on-demand endpoint migration trigger', () => {
    const flush = () => new Promise((r) => setTimeout(r, 0));

    it('legacy delivery verified by a tenant secret triggers exactly once with unchanged response', async () => {
      const res = await legacyPOST(req(body(), SECRETS[A]));
      await flush();
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ received: true, processed: true });
      expect(migrate).toHaveBeenCalledTimes(1);
      expect(migrate).toHaveBeenCalledWith(A);
    });

    it('tenant-mismatch (ignored) and malformed-but-verified legacy deliveries also trigger', async () => {
      await legacyPOST(req(body({ tenant_id: B }), SECRETS[A]));
      await legacyPOST(req(JSON.stringify({ id: 'evt_x', object: 'event' }), SECRETS[A]));
      await flush();
      expect(migrate).toHaveBeenCalledTimes(2);
      expect(migrate).toHaveBeenNthCalledWith(1, A);
      expect(migrate).toHaveBeenNthCalledWith(2, A);
    });

    it('platform-verified legacy deliveries (license order, untagged, tagged) trigger nothing', async () => {
      const lic = JSON.stringify({
        id: 'evt_lic', object: 'event', type: 'checkout.session.completed',
        data: { object: { id: 'cs_1', metadata: { is_license_order: 'true' } } },
      });
      await legacyPOST(req(lic, PLATFORM));
      await legacyPOST(req(body(), PLATFORM));
      await legacyPOST(req(body({ tenant_id: B }), PLATFORM));
      await flush();
      expect(migrate).not.toHaveBeenCalled();
    });

    it('per-tenant route delivery triggers nothing', async () => {
      expect((await tenantPOST(req(body(), SECRETS[A]), tenantCtx(A))).status).toBe(200);
      await flush();
      expect(migrate).not.toHaveBeenCalled();
    });

    it('invalid signature and missing header trigger nothing', async () => {
      expect((await legacyPOST(req(body(), null, 't=1,v1=deadbeef'))).status).toBe(401);
      expect((await legacyPOST(req(body(), null))).status).toBe(400);
      await flush();
      expect(migrate).not.toHaveBeenCalled();
    });

    it('a trigger that throws or rejects does not change status or body', async () => {
      const baseline = await (await legacyPOST(req(body(), SECRETS[A]))).json();
      migrate.mockImplementationOnce(() => { throw new Error('boom'); });
      const r1 = await legacyPOST(req(body(), SECRETS[A]));
      migrate.mockImplementationOnce(async () => { throw new Error('reject'); });
      const r2 = await legacyPOST(req(body(), SECRETS[A]));
      await flush();
      for (const r of [r1, r2]) {
        expect(r.status).toBe(200);
        expect({ ...(await r.json()), processingTimeMs: 0 }).toEqual({ ...baseline, processingTimeMs: 0 });
      }
    });

    it('the response does not wait on the trigger', async () => {
      migrate.mockImplementation(() => new Promise<void>(() => {}));
      const res = await legacyPOST(req(body(), SECRETS[A]));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ processed: true });
    });
  });
});
