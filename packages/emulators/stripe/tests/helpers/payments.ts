import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import Stripe from 'stripe';
import { expect } from 'vitest';
import { EmulatorHost } from '@alga-psa/emulator-host';
import stripeEmulator from '../../src/index';

export const SECRET_KEY = 'sk_test_algasim';
export const WEBHOOK_SECRET = 'whsec_algasim';
export const ACCOUNT = 'acct_merchant';
export const OTHER_ACCOUNT = 'acct_other';

export const STATE_VIEWS = [
  'payment-methods',
  'confirmation-tokens',
  'setup-intents',
  'charges',
  'refunds',
  'disputes',
  'application-fees',
  'balance-transactions',
] as const;

export interface Delivery {
  path: string;
  payload: string;
  signature: string;
}

export interface RawResponse {
  status: number;
  headers: Headers;
  body: any;
}

export interface RawOptions {
  account?: string;
  /** Encoded exactly as AlgaPay does: `URLSearchParams` with literal bracket keys. */
  form?: Record<string, string> | Array<[string, string]>;
  key?: string;
}

export async function startPaymentsHarness() {
  const received: Delivery[] = [];
  const sink = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    received.push({
      path: req.url ?? '',
      payload: Buffer.concat(chunks).toString('utf8'),
      signature: String(req.headers['stripe-signature'] ?? ''),
    });
    res.writeHead(200).end();
  });
  sink.listen(0, '127.0.0.1');
  await once(sink, 'listening');
  const sinkBase = `http://127.0.0.1:${(sink.address() as AddressInfo).port}`;

  const host = new EmulatorHost({ emulators: [stripeEmulator], controlPort: 0, ports: { stripe: 0 } });
  const { controlPort, ports } = await host.start();
  const base = `http://127.0.0.1:${ports.stripe}`;
  const control = `http://127.0.0.1:${controlPort}`;
  const stripe = new Stripe(SECRET_KEY, { host: '127.0.0.1', port: ports.stripe!, protocol: 'http' });

  async function post(path: string, body: unknown = {}): Promise<{ status: number; body: any }> {
    const response = await fetch(`${control}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }

  async function ok(path: string, body?: unknown): Promise<any> {
    const response = await post(path, body);
    expect(response.body, JSON.stringify(response.body)).toMatchObject({ ok: true });
    return response.body.result;
  }

  const seed = (name: string, params: Record<string, unknown>) => ok(`/control/stripe/seed/${name}`, params);
  const action = (name: string, params: Record<string, unknown>) => ok(`/control/stripe/actions/${name}`, params);
  const tryAction = (name: string, params: Record<string, unknown>) => post(`/control/stripe/actions/${name}`, params);
  const trySeed = (name: string, params: Record<string, unknown>) => post(`/control/stripe/seed/${name}`, params);
  const state = async (view: string): Promise<any[]> =>
    (await (await fetch(`${control}/control/stripe/state/${view}`)).json()).result;

  /** Everything a rejected control or request must leave alone. */
  async function snapshot() {
    const views = [...STATE_VIEWS, 'events', 'customers'];
    return Object.fromEntries(await Promise.all(views.map(async (view) => [view, await state(view)])));
  }

  async function raw(method: 'GET' | 'POST', path: string, options: RawOptions = {}): Promise<RawResponse> {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${SECRET_KEY}`,
        ...(options.account ? { 'stripe-account': options.account } : {}),
        ...(options.key ? { 'idempotency-key': options.key } : {}),
        ...(options.form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
      },
      ...(options.form ? { body: new URLSearchParams(options.form).toString() } : {}),
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
  }

  /** A fresh emulator with the webhook sink and two connected accounts. */
  async function reset(): Promise<void> {
    await ok('/control/stripe/reset');
    received.length = 0;
    await seed('config', { webhookTarget: `${sinkBase}/cli` });
    await seed('account', { id: ACCOUNT, state: 'ready' });
    await seed('account', { id: OTHER_ACCOUNT, state: 'ready' });
  }

  async function stop(): Promise<void> {
    await host.stop();
    sink.closeAllConnections();
    sink.close();
  }

  const events = (): Stripe.Event[] =>
    received.map(({ payload, signature }) => stripe.webhooks.constructEvent(payload, signature, WEBHOOK_SECRET));

  return {
    base, control, sinkBase, stripe, received, events,
    post, ok, seed, trySeed, action, tryAction, state, snapshot, raw, reset, stop,
  };
}

export type PaymentsHarness = Awaited<ReturnType<typeof startPaymentsHarness>>;
