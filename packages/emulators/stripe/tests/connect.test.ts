import http from 'node:http';
import Stripe from 'stripe';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { EmulatorHost } from '@alga-psa/emulator-host';
import stripeEmulator from '../src/index';

const SECRET_KEY = 'sk_test_algasim';
const WEBHOOK_SECRET = 'whsec_algasim';

let host: EmulatorHost;
let base: string;
let control: string;
let stripe: Stripe;
let sink: http.Server;
let sinkBase: string;
const received: Array<{ path: string; payload: string; signature: string }> = [];

async function controlPost(path: string, body?: unknown): Promise<any> {
  const response = await fetch(`${control}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  return response.json();
}

async function controlGet(path: string): Promise<any> {
  return (await fetch(`${control}${path}`)).json();
}

function parseOnboardingActionPath(html: string, actionSuffix: string): string {
  const match = new RegExp(`action="(/connect/setup/s/[^"]+/${actionSuffix})"`).exec(html);
  if (!match) {
    throw new Error(`Could not find onboarding action ending in /${actionSuffix}`);
  }
  return match[1];
}

beforeAll(async () => {
  sink = http
    .createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      received.push({
        path: req.url ?? '',
        payload: Buffer.concat(chunks).toString('utf8'),
        signature: String(req.headers['stripe-signature'] ?? ''),
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ received: true }));
    })
    .listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => sink.once('listening', resolve));
  sinkBase = `http://127.0.0.1:${(sink.address() as { port: number }).port}`;

  host = new EmulatorHost({ emulators: [stripeEmulator], controlPort: 0, ports: { stripe: 0 } });
  const { controlPort, ports } = await host.start();
  base = `http://127.0.0.1:${ports.stripe}`;
  control = `http://127.0.0.1:${controlPort}`;
  stripe = new Stripe(SECRET_KEY, { host: '127.0.0.1', port: ports.stripe, protocol: 'http' });
});

afterAll(async () => {
  await host?.stop();
  await new Promise<void>((resolve) => sink.close(() => resolve()));
});

beforeEach(async () => {
  received.length = 0;
  await controlPost('/control/stripe/reset');
  await controlPost('/control/stripe/seed/config', {
    secretKey: SECRET_KEY,
    webhookSecret: WEBHOOK_SECRET,
    webhookTarget: `${sinkBase}/cli`,
  });
});

describe('stripe emulator connect accounts & account links', () => {
  it('creates, retrieves, lists, and deletes Express accounts with Stripe-faithful fields', async () => {
    const account = await stripe.accounts.create({
      type: 'express',
      country: 'US',
      email: 'merchant@acme.test',
      business_type: 'company',
      business_profile: { name: 'Acme MSP' },
      capabilities: {
        card_payments: { requested: true },
        transfers: { requested: true },
        us_bank_account_ach_payments: { requested: true },
      },
      metadata: { merchant_id: 'merch_1' },
    });

    expect(account.id).toMatch(/^acct_/);
    expect(account.object).toBe('account');
    expect(account.type).toBe('express');
    expect(account.country).toBe('US');
    expect(account.default_currency).toBe('usd');
    expect(account.email).toBe('merchant@acme.test');
    expect(account.charges_enabled).toBe(false);
    expect(account.payouts_enabled).toBe(false);
    expect(account.details_submitted).toBe(false);
    expect(account.capabilities).toEqual({
      card_payments: 'inactive',
      transfers: 'inactive',
      us_bank_account_ach_payments: 'inactive',
    });
    expect(account.controller).toMatchObject({
      type: 'application',
      is_controller: true,
      requirement_collection: 'stripe',
      stripe_dashboard: { type: 'express' },
      losses: { payments: 'application' },
      fees: { payer: 'application' },
    });
    expect(account.requirements?.currently_due?.length).toBeGreaterThan(0);
    expect(account.requirements?.disabled_reason).toBe('requirements.past_due');
    expect(account.metadata).toEqual({ merchant_id: 'merch_1' });

    const retrieved = await stripe.accounts.retrieve(account.id);
    expect(retrieved.id).toBe(account.id);
    expect(retrieved.capabilities).toEqual(account.capabilities);

    const viaHeader = await stripe.accounts.retrieve(undefined as any, { stripeAccount: account.id });
    expect(viaHeader.id).toBe(account.id);

    const list = await stripe.accounts.list();
    expect(list.data.map((a) => a.id)).toEqual([account.id]);

    const deleted = await stripe.accounts.del(account.id);
    expect(deleted).toEqual({ id: account.id, object: 'account', deleted: true });
    await expect(stripe.accounts.retrieve(account.id)).rejects.toMatchObject({
      statusCode: 404,
      code: 'resource_missing',
    });
  });

  it('supports controller-based account creation and rejects invalid type/controller combinations', async () => {
    const controlled = await stripe.accounts.create({
      country: 'ca',
      controller: {
        fees: { payer: 'application' },
        losses: { payments: 'application' },
        requirement_collection: 'stripe',
        stripe_dashboard: { type: 'express' },
      },
      capabilities: {
        card_payments: { requested: true },
        transfers: { requested: true },
      },
    });
    expect(controlled.type).toBe('none');
    expect(controlled.country).toBe('CA');
    expect(controlled.default_currency).toBe('cad');
    expect(controlled.controller).toMatchObject({
      type: 'application',
      is_controller: true,
      requirement_collection: 'stripe',
      stripe_dashboard: { type: 'express' },
    });

    await expect(
      stripe.accounts.create({ type: 'express', controller: { requirement_collection: 'stripe' } } as any),
    ).rejects.toMatchObject({ statusCode: 400, type: 'StripeInvalidRequestError' });

    await expect(stripe.accounts.create({} as any)).rejects.toMatchObject({
      statusCode: 400,
      type: 'StripeInvalidRequestError',
    });

    await expect(
      stripe.accounts.create({ type: 'express', country: 'USA' }),
    ).rejects.toMatchObject({ statusCode: 400, param: 'country' });
  });

  it('creates single-use, expiring AccountLinks and enforces account_update restrictions', async () => {
    const expressAcct = await stripe.accounts.create({
      type: 'express',
      country: 'US',
      capabilities: { card_payments: { requested: true }, transfers: { requested: true } },
    });

    // account_update is rejected when controller.requirement_collection is stripe.
    await expect(
      stripe.accountLinks.create({
        account: expressAcct.id,
        type: 'account_update',
        refresh_url: 'http://127.0.0.1:3100/onboarding/1/provider/refresh',
        return_url: 'http://127.0.0.1:3100/onboarding/1/provider/return',
      }),
    ).rejects.toMatchObject({ statusCode: 400, type: 'StripeInvalidRequestError' });

    // Missing refresh_url fails with param='refresh_url'.
    await expect(
      stripe.accountLinks.create({
        account: expressAcct.id,
        type: 'account_onboarding',
        return_url: 'http://127.0.0.1:3100/return',
      } as any),
    ).rejects.toMatchObject({ statusCode: 400, code: 'parameter_missing', param: 'refresh_url' });

    const link = await stripe.accountLinks.create({
      account: expressAcct.id,
      type: 'account_onboarding',
      refresh_url: 'http://127.0.0.1:3100/onboarding/1/provider/refresh',
      return_url: 'http://127.0.0.1:3100/onboarding/1/provider/return',
    });

    expect(link.object).toBe('account_link');
    expect(link.expires_at - link.created).toBe(300);
    expect(link.url).toContain(`/connect/setup/c/${expressAcct.id}/`);

    // Post-AccountLink restriction: cannot update business_type when requirement_collection is stripe.
    await expect(
      stripe.accounts.update(expressAcct.id, { business_type: 'individual' }),
    ).rejects.toMatchObject({ statusCode: 400, param: 'business_type' });

    // Metadata update still succeeds and emits account.updated.
    const updated = await stripe.accounts.update(expressAcct.id, { metadata: { step: 'linked' } });
    expect(updated.metadata).toEqual({ step: 'linked' });

    // First visit renders hosted onboarding; second visit redirects to refresh_url (single-use).
    const firstVisit = await fetch(link.url, { redirect: 'manual' });
    expect(firstVisit.status).toBe(200);
    const html = await firstVisit.text();
    expect(html).toContain(expressAcct.id);

    const secondVisit = await fetch(link.url, { redirect: 'manual' });
    expect(secondVisit.status).toBe(303);
    expect(secondVisit.headers.get('location')).toBe('http://127.0.0.1:3100/onboarding/1/provider/refresh');

    // Expiry via virtual clock: an unused link redirects to refresh_url after 5 minutes.
    const link2 = await stripe.accountLinks.create({
      account: expressAcct.id,
      type: 'account_onboarding',
      refresh_url: 'http://127.0.0.1:3100/onboarding/1/provider/refresh',
      return_url: 'http://127.0.0.1:3100/onboarding/1/provider/return',
    });
    const clockAdvance = await controlPost('/control/clock/advance', { duration: '6m' });
    expect(clockAdvance.ok).toBe(true);
    const expiredVisit = await fetch(link2.url, { redirect: 'manual' });
    expect(expiredVisit.status).toBe(303);
    expect(expiredVisit.headers.get('location')).toBe('http://127.0.0.1:3100/onboarding/1/provider/refresh');

    // Custom account allows account_update links.
    const customAcct = await stripe.accounts.create({
      type: 'custom',
      country: 'US',
      capabilities: { card_payments: { requested: true }, transfers: { requested: true } },
    });
    const customUpdateLink = await stripe.accountLinks.create({
      account: customAcct.id,
      type: 'account_update',
      refresh_url: 'http://127.0.0.1:3100/refresh',
      return_url: 'http://127.0.0.1:3100/return',
    });
    expect(customUpdateLink.object).toBe('account_link');
  });

  it('completes hosted onboarding, delivers signed account.updated webhooks with previous_attributes, and redirects to return_url', async () => {
    const account = await stripe.accounts.create({
      type: 'express',
      country: 'US',
      email: 'ops@msp.test',
      capabilities: {
        card_payments: { requested: true },
        transfers: { requested: true },
        us_bank_account_ach_payments: { requested: true },
      },
    });
    const link = await stripe.accountLinks.create({
      account: account.id,
      type: 'account_onboarding',
      refresh_url: 'http://127.0.0.1:3100/onboarding/abc/provider/refresh',
      return_url: 'http://127.0.0.1:3100/onboarding/abc/provider/return',
    });

    const page = await fetch(link.url);
    expect(page.status).toBe(200);
    const html = await page.text();
    const submitPath = parseOnboardingActionPath(html, 'complete');

    const before = received.length;
    const submit = await fetch(`${base}${submitPath}`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        business_name: 'MSP Solutions LLC',
        email: 'billing@msp.test',
        business_url: 'https://msp.test',
        mcc: '7372',
      }).toString(),
    });
    expect(submit.status).toBe(303);
    expect(submit.headers.get('location')).toBe('http://127.0.0.1:3100/onboarding/abc/provider/return');

    const after = await stripe.accounts.retrieve(account.id);
    expect(after.charges_enabled).toBe(true);
    expect(after.payouts_enabled).toBe(true);
    expect(after.details_submitted).toBe(true);
    expect(after.capabilities).toEqual({
      card_payments: 'active',
      transfers: 'active',
      us_bank_account_ach_payments: 'active',
    });
    expect(after.requirements?.currently_due).toEqual([]);
    expect(after.requirements?.disabled_reason).toBeNull();
    expect(after.business_profile?.name).toBe('MSP Solutions LLC');

    const deliveries = received.slice(before);
    const accountUpdatedDelivery = deliveries.find(
      (d) => JSON.parse(d.payload).type === 'account.updated',
    );
    expect(accountUpdatedDelivery).toBeDefined();

    const verifiedEvent = stripe.webhooks.constructEvent(
      accountUpdatedDelivery!.payload,
      accountUpdatedDelivery!.signature,
      WEBHOOK_SECRET,
    );
    expect(verifiedEvent.type).toBe('account.updated');
    expect(verifiedEvent.account).toBe(account.id);
    expect(verifiedEvent.livemode).toBe(false);
    expect(verifiedEvent.data.object).toMatchObject({
      id: account.id,
      charges_enabled: true,
      payouts_enabled: true,
      details_submitted: true,
    });
    expect(verifiedEvent.data.previous_attributes).toMatchObject({
      charges_enabled: false,
      payouts_enabled: false,
      details_submitted: false,
      capabilities: {
        card_payments: 'inactive',
        transfers: 'inactive',
      },
    });
  });

  it('supports card-only, pending, early exit, and rejected hosted onboarding outcomes', async () => {
    const createAndOpen = async () => {
      const acct = await stripe.accounts.create({
        type: 'express',
        country: 'US',
        capabilities: { card_payments: { requested: true }, transfers: { requested: true } },
      });
      const link = await stripe.accountLinks.create({
        account: acct.id,
        type: 'account_onboarding',
        refresh_url: 'http://127.0.0.1:3100/refresh',
        return_url: 'http://127.0.0.1:3100/return',
      });
      const html = await (await fetch(link.url)).text();
      return { acct, html };
    };

    // Early exit: hitting return_url leaves onboarding incomplete.
    {
      const { acct, html } = await createAndOpen();
      const exitPath = parseOnboardingActionPath(html, 'exit');
      const res = await fetch(`${base}${exitPath}`, { method: 'POST', redirect: 'manual' });
      expect(res.status).toBe(303);
      expect(res.headers.get('location')).toBe('http://127.0.0.1:3100/return');
      const fetched = await stripe.accounts.retrieve(acct.id);
      expect(fetched.details_submitted).toBe(false);
      expect(fetched.charges_enabled).toBe(false);
    }

    // Card-only verification.
    {
      const { acct, html } = await createAndOpen();
      const path = parseOnboardingActionPath(html, 'card-only');
      await fetch(`${base}${path}`, { method: 'POST', redirect: 'manual' });
      const fetched = await stripe.accounts.retrieve(acct.id);
      expect(fetched.details_submitted).toBe(true);
      expect(fetched.charges_enabled).toBe(true);
      expect(fetched.payouts_enabled).toBe(false);
      expect(fetched.capabilities).toEqual({ card_payments: 'active', transfers: 'inactive' });
    }

    // Pending review.
    {
      const { acct, html } = await createAndOpen();
      const path = parseOnboardingActionPath(html, 'pending');
      await fetch(`${base}${path}`, { method: 'POST', redirect: 'manual' });
      const fetched = await stripe.accounts.retrieve(acct.id);
      expect(fetched.details_submitted).toBe(true);
      expect(fetched.charges_enabled).toBe(false);
      expect(fetched.capabilities).toEqual({ card_payments: 'pending', transfers: 'pending' });
      expect(fetched.requirements?.disabled_reason).toBe('requirements.pending_verification');
      expect(fetched.requirements?.pending_verification).toContain('individual.verification.document');
    }

    // Rejected.
    {
      const { acct, html } = await createAndOpen();
      const path = parseOnboardingActionPath(html, 'reject');
      await fetch(`${base}${path}`, { method: 'POST', redirect: 'manual' });
      const fetched = await stripe.accounts.retrieve(acct.id);
      expect(fetched.charges_enabled).toBe(false);
      expect(fetched.requirements?.disabled_reason).toBe('rejected.fraud');
    }
  });

  it('routes Connect events only to connect:true webhook endpoints (and config targets)', async () => {
    const platformSecret = 'whsec_platform_only';
    const connectSecret = 'whsec_connect_only';

    await controlPost('/control/stripe/seed/webhook-endpoint', {
      id: 'we_platform',
      url: `${sinkBase}/platform`,
      enabledEvents: ['*'],
      connect: false,
      secret: platformSecret,
    });
    await controlPost('/control/stripe/seed/webhook-endpoint', {
      id: 'we_connect',
      url: `${sinkBase}/connect`,
      enabledEvents: ['account.updated', 'capability.updated'],
      connect: true,
      secret: connectSecret,
    });

    const acct = await stripe.accounts.create({
      type: 'express',
      country: 'US',
      capabilities: { card_payments: { requested: true }, transfers: { requested: true } },
    });
    await controlPost('/control/stripe/actions/update-account', {
      accountId: acct.id,
      state: 'ready',
    });

    expect(received.filter((r) => r.path === '/platform')).toHaveLength(0);
    const connectHits = received.filter((r) => r.path === '/connect');
    expect(connectHits.length).toBeGreaterThanOrEqual(2);
    for (const hit of connectHits) {
      const evt = stripe.webhooks.constructEvent(hit.payload, hit.signature, connectSecret);
      expect(evt.account).toBe(acct.id);
    }

    // Config-level webhookTarget (like `stripe listen`) also receives Connect events.
    expect(received.some((r) => r.path === '/cli' && JSON.parse(r.payload).type === 'account.updated')).toBe(true);
  });

  it('supports capabilities API, login links, reject API, control seeders/actions, and operation faults', async () => {
    const acct = await stripe.accounts.create({
      type: 'express',
      country: 'US',
      capabilities: { card_payments: { requested: true } },
    });

    const caps = await stripe.accounts.listCapabilities(acct.id);
    expect(caps.data.map((c) => c.id)).toEqual(['card_payments']);

    const added = await stripe.accounts.updateCapability(acct.id, 'transfers', { requested: true });
    expect(added.id).toBe('transfers');
    expect(added.requested).toBe(true);

    const loginLink = await stripe.accounts.createLoginLink(acct.id);
    expect(loginLink.object).toBe('login_link');
    expect(loginLink.url).toContain(`/connect/express/${acct.id}/`);

    const rejected = await stripe.accounts.reject(acct.id, { reason: 'terms_of_service' });
    expect(rejected.charges_enabled).toBe(false);
    expect(rejected.requirements?.disabled_reason).toBe('rejected.terms_of_service');

    // Control seeder & complete-account-link action
    const seeded = await controlPost('/control/stripe/seed/account', {
      id: 'acct_seeded_1',
      type: 'express',
      email: 'seeded@msp.test',
      capabilities: ['card_payments', 'transfers'],
      state: 'unverified',
    });
    expect(seeded.ok).toBe(true);
    const link = await stripe.accountLinks.create({
      account: 'acct_seeded_1',
      type: 'account_onboarding',
      refresh_url: 'http://127.0.0.1:3100/refresh',
      return_url: 'http://127.0.0.1:3100/return',
    });
    const completed = await controlPost('/control/stripe/actions/complete-account-link', {
      url: link.url,
      outcome: 'complete',
    });
    expect(completed.ok).toBe(true);
    expect(completed.result.charges_enabled).toBe(true);

    // Repeating complete-account-link on the same single-use URL triggers refresh redirect.
    const replay = await controlPost('/control/stripe/actions/complete-account-link', {
      url: link.url,
      outcome: 'complete',
    });
    expect(replay.result.status).toBe('redirect_refresh');
    expect(replay.result.redirectUrl).toBe('http://127.0.0.1:3100/refresh');

    const accountsView = await controlGet('/control/stripe/state/accounts');
    expect(accountsView.result.length).toBe(2);

    // Armed fault on account_links.create (remaining: 3 so SDK auto-retry still surfaces the 503).
    await controlPost('/control/stripe/faults/operation-fault/arm', {
      operation: 'account_links.create',
      status: 503,
      code: 'api_error',
      message: 'Connect temporary outage',
      remaining: 3,
    });
    await expect(
      stripe.accountLinks.create({
        account: 'acct_seeded_1',
        type: 'account_onboarding',
        refresh_url: 'http://127.0.0.1:3100/refresh',
        return_url: 'http://127.0.0.1:3100/return',
      }),
    ).rejects.toMatchObject({ statusCode: 503 });
  });
});
