/**
 * Stripe emits `payment_intent.succeeded` and `checkout.session.completed` for
 * the same settlement roughly 0.7s apart. Whichever lands second used to find
 * the invoice already flipped to `paid` and be rejected as "Cannot accept
 * payment for invoice with status: paid", which the webhook route reported back
 * to Stripe as `processed:false` — every successful payment looked failed in the
 * MSP's Stripe dashboard (alga-2026-0003329).
 *
 * These tests pin the shared idempotency guard in `recordPaymentFromWebhook`
 * (both orders are a no-op success), that a genuine rejection is still a
 * rejection, and that `processWebhookEvent` now files a rejected event as
 * `failed` with the error instead of `completed`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, any>;

const store = vi.hoisted(() => ({
  tables: {} as Record<string, Row[]>,
  seq: 0,
  algaPayEnabled: false,
  recoveredCredit: false,
}));

function rows(table: string): Row[] {
  store.tables[table] = store.tables[table] ?? [];
  return store.tables[table];
}

/**
 * Minimal knex-shaped builder over the in-memory tables: enough for
 * where(obj) / where(col, op, val) / first / insert / returning / update /
 * sum('x as y') / orderBy / select / forUpdate, awaited directly or via first().
 */
function makeBuilder(table: string, predicates: Array<(row: Row) => boolean> = []) {
  let aggregate: { column: string; alias: string } | null = null;
  let pending: (() => any) | null = null;
  let returningColumn: string | null = null;
  let inserted: Row[] = [];

  const matched = () => rows(table).filter((row) => predicates.every((p) => p(row)));

  const execute = () => {
    if (pending) return pending();
    if (aggregate) {
      const total = matched().reduce((sum, row) => sum + Number(row[aggregate!.column] ?? 0), 0);
      return [{ [aggregate.alias]: String(total) }];
    }
    return matched();
  };

  const builder: any = {
    clone: () => makeBuilder(table, [...predicates]),
    modify(apply: (query: any) => void) { apply(builder); return builder; },
    orderByRaw: () => builder,
    where(a: any, b?: any, c?: any) {
      if (typeof a === 'function') {
        // The expiry lookup matches a recovered session OR the link's current session.
        const groups: Array<(row: Row) => boolean> = [];
        const query = {
          whereRaw(_expression: string, [sessionId]: [string]) {
            groups.push((row) => row.credit_recovery_checkout?.session_id === sessionId);
            return query;
          },
          orWhere(apply: (group: any) => void) {
            const group = makeBuilder(table);
            apply(group);
            groups.push((row) => group.matchingRows().includes(row));
            return query;
          },
        };
        a(query);
        predicates.push((row) => groups.some((matches) => matches(row)));
      } else if (typeof a === 'object' && a !== null) {
        predicates.push((row) => Object.entries(a).every(([key, value]) => row[key] === value));
      } else if (c !== undefined) {
        predicates.push((row) => {
          if (b === '>' && typeof c === 'string') return row[a] > c;
          const left = Number(row[a] ?? 0);
          const right = Number(c);
          if (b === '>') return left > right;
          if (b === '<') return left < right;
          if (b === '>=') return left >= right;
          if (b === '<=') return left <= right;
          return row[a] === c;
        });
      } else {
        predicates.push((row) => row[a] === b);
      }
      return builder;
    },
    whereIn(column: string, values: unknown[]) {
      predicates.push((row) => values.includes(row[column]));
      return builder;
    },
    matchingRows: matched,
    whereNotExists(query: { matchingRows: () => Row[] }) {
      predicates.push(() => query.matchingRows().length === 0);
      return builder;
    },
    whereRaw(expression: string, bindings: string[] = []) {
      if (table === 'payment_webhook_events' && rows(table).every((row) => !row.event_data?.data?.object)) {
        // Synthetic events here have no provider payload. Exercise receipt
        // matching against the actual JSONB in the migrated PostgreSQL suite.
        if (expression === 'event_data @> ?::jsonb') predicates.push(() => false);
        return builder;
      }
      if (expression === "(metadata->>'payment_intent' IS NULL OR metadata->>'payment_intent' = ?)") {
        predicates.push((row) => row.metadata?.payment_intent == null || row.metadata.payment_intent === bindings[0]);
      } else if (expression.includes('COALESCE')) {
        predicates.push((row) => (row.metadata?.payment_intent ?? bindings[0]) === bindings[1]);
      } else if (expression.endsWith('IS NULL')) {
        predicates.push((row) => row.metadata?.payment_intent == null);
      } else if (expression === "metadata->>'payment_intent' = ?") {
        predicates.push((row) => row.metadata?.payment_intent === bindings[0]);
      } else {
        throw new Error(`Unexpected SQL predicate: ${expression}`);
      }
      return builder;
    },
    havingRaw() {
      if (table !== 'payment_webhook_events' || matched().length) {
        throw new Error('Receipt aggregation requires the migrated PostgreSQL fixture');
      }
      return builder;
    },
    select: () => builder,
    orderBy: () => builder,
    forUpdate: () => builder,
    sum(expression: string) {
      const [column, alias] = expression.split(' as ');
      aggregate = { column: column.trim(), alias: (alias ?? column).trim() };
      return builder;
    },
    insert(payload: Row | Row[]) {
      inserted = (Array.isArray(payload) ? payload : [payload]).map((row) => ({
        payment_id: `pay-${++store.seq}`,
        event_id: `evt-row-${store.seq}`,
        ...row,
      }));
      rows(table).push(...inserted);
      pending = () => (returningColumn ? inserted.map((row) => ({ [returningColumn!]: row[returningColumn!] })) : inserted);
      return builder;
    },
    returning(column: string) {
      returningColumn = column;
      return builder;
    },
    update(patch: Row) {
      const targets = matched();
      for (const row of targets) {
        for (const [key, value] of Object.entries(patch)) {
          if (value === undefined) continue;
          row[key] = key === 'metadata' ? { ...row[key], ...value } : value;
        }
      }
      pending = () => targets.length;
      return builder;
    },
    async first() {
      const result = await execute();
      return Array.isArray(result) ? result[0] : result;
    },
    then(resolve: (value: any) => unknown, reject?: (reason: unknown) => unknown) {
      return Promise.resolve(execute()).then(resolve, reject);
    },
  };

  return builder;
}

const knexStub = vi.hoisted(() => ({
  transaction: (work: (conn: unknown) => unknown) => work(knexStub),
  fn: { now: () => 'now()' },
  raw: vi.fn((sql: string, bindings: string[] = []) => {
    if (sql.includes('to_regclass')) return { rows: [{ exists: false }] };
    if (sql.includes('jsonb_build_object')) return { expire_state: 'confirmed', payment_intent: bindings[0] };
    return JSON.parse(bindings[0] ?? '{}');
  }),
}));

vi.mock('@alga-psa/billing/services/algapay/hostedLinkResolver', async (importOriginal) => ({
  ...await importOriginal(),
  isAlgaPayFlagEnabled: async () => store.algaPayEnabled,
}));
vi.mock('@alga-psa/billing/services/invoiceCollectionOwner', () => ({
  resolveInvoiceCollectionOwner: vi.fn(async () => ({
    owner: 'direct', reason: 'direct-assumed', ...(store.recoveredCredit ? { initialCreditResolved: true } : {}),
  })),
}));
vi.mock('@alga-psa/db', () => ({
  getConnection: vi.fn(async () => knexStub),
  tenantDb: () => ({ table: (name: string) => makeBuilder(name) }),
}));

const recordExternalPayment = vi.hoisted(() => vi.fn(async (_knex: unknown, _tenant: string, input: any) => {
  const invoice = store.tables.invoices?.find((row) => row.invoice_id === input.invoiceId);
  const existing = input.dedupeByReference
    ? store.tables.invoice_payments?.find((row) => row.invoice_id === input.invoiceId
      && row.payment_method === input.provider
      && row.reference_number === input.referenceNumber)
    : undefined;
  if (existing) {
    return { success: true, paymentRecorded: false, paymentId: existing.payment_id, alreadyRecorded: true };
  }
  const paymentId = `pay-ext-${++store.seq}`;
  rows('invoice_payments').push({
    payment_id: paymentId,
    invoice_id: input.invoiceId,
    amount: input.amount,
    payment_method: input.provider,
    reference_number: input.referenceNumber,
    status: 'completed',
  });
  const totalPaid = rows('invoice_payments')
    .filter((row) => row.invoice_id === input.invoiceId)
    .reduce((sum, row) => sum + Number(row.amount), 0);
  if (invoice) {
    invoice.status = totalPaid >= Number(invoice.total_amount) ? 'paid' : 'partially_applied';
  }
  return { success: true, paymentRecorded: true, paymentId, newStatus: invoice?.status, totalPaid };
}));

vi.mock('@alga-psa/billing/services/accountingSync/recordExternalPayment', () => ({ recordExternalPayment }));
vi.mock('@alga-psa/billing/services/accountingSync/invoiceTerminalStatusHandlers', async (importOriginal) => ({
  ...await importOriginal(),
  registerInvoiceTerminalStatusHandler: vi.fn(),
  listActiveInvoicePaymentLinks: vi.fn(async () => []),
  listPendingInvoicePaymentLinks: vi.fn(async () => []),
}));
vi.mock('@alga-psa/billing/services/invoiceBillingRecipientService', () => ({
  resolveInvoiceBillingRecipient: vi.fn(async () => null),
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishWorkflowEvent: vi.fn(async () => undefined) }));
vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../../lib/payments/StripePaymentProvider', () => ({
  createStripePaymentProvider: vi.fn(),
  StripeCheckoutExpirationUnconfirmedError: class extends Error {},
}));
vi.mock('../../../lib/payments/SavedPaymentMethodService', () => ({ SavedPaymentMethodService: { create: vi.fn() } }));
vi.mock('../../../lib/payments/AutopayService', () => ({ AutopayService: { create: vi.fn() } }));
vi.mock('../../../lib/temporal/invoiceAutopay', () => ({ signalInvoiceAutopay: vi.fn() }));
vi.mock('server/src/lib/utils/transactionUtils', () => ({ recordTransaction: vi.fn() }));

import { PaymentService } from '../../../lib/payments/PaymentService';

const TENANT = 'tenant-jrm360';
const INVOICE = 'inv-000008';
const PAYMENT_INTENT = 'pi_live_1';

function webhookEvent(overrides: Record<string, unknown> = {}) {
  return {
    eventId: 'evt_default',
    eventType: 'payment_intent.succeeded',
    provider: 'stripe',
    payload: {},
    invoiceId: INVOICE,
    amount: 100,
    currency: 'USD',
    status: 'succeeded',
    paymentIntentId: PAYMENT_INTENT,
    ...overrides,
  } as any;
}

const paymentIntentSucceeded = () => webhookEvent({ eventId: 'evt_pi', eventType: 'payment_intent.succeeded' });
const checkoutSessionCompleted = (overrides: Record<string, unknown> = {}) => webhookEvent({
  eventId: 'evt_cs',
  eventType: 'checkout.session.completed',
  externalLinkId: 'cs_live_1',
  ...overrides,
});

const webhookRow = (eventId: string) =>
  store.tables.payment_webhook_events.find((row) => row.external_event_id === eventId);

const paymentRows = () => store.tables.invoice_payments ?? [];

describe('PaymentService webhook idempotency across the Stripe event pair', () => {
  let service: PaymentService;

  beforeEach(async () => {
    store.tables = {
      payment_provider_configs: [],
      payment_webhook_events: [],
      invoice_payments: [],
      invoice_payment_links: [
        { link_id: 'link-1', invoice_id: INVOICE, provider_type: 'stripe', status: 'active', external_link_id: 'cs_live_1' },
        { link_id: 'link-2', invoice_id: INVOICE, provider_type: 'stripe', status: 'active', external_link_id: 'cs_live_2' },
      ],
      invoices: [
        {
          invoice_id: INVOICE,
          invoice_number: 'INV-000008',
          client_id: 'client-1',
          total_amount: 100,
          credit_applied: 0,
          currency_code: 'USD',
          status: 'sent',
        },
      ],
    };
    store.seq = 0;
    store.algaPayEnabled = false;
    store.recoveredCredit = false;
    recordExternalPayment.mockClear();
    service = await PaymentService.create(TENANT);
  });

  it.each([true, false])('requires local checkout settlement before releasing its hold with AlgaPay enabled=%s', async (enabled) => {
    store.algaPayEnabled = enabled;
    const link = { invoice_id: INVOICE, link_id: 'link-1', external_link_id: 'cs_live_1', provider_type: 'stripe', status: 'expire_pending' };
    store.tables.invoice_payment_links = [link];
    const retirement = service as unknown as {
      provider: unknown;
      confirmProviderExpiration(row: typeof link): Promise<void>;
    };
    retirement.provider = {
      providerType: 'stripe',
      expirePaymentLink: vi.fn().mockRejectedValue(new Error('Session is already closed')),
      getPaymentLinkStatus: vi.fn().mockResolvedValue({ status: 'succeeded', paymentId: PAYMENT_INTENT }),
    };

    if (!enabled) {
      await retirement.confirmProviderExpiration(link);
      expect(link.status).toBe('completed');
      return;
    }

    await expect(retirement.confirmProviderExpiration(link)).rejects.toThrow();
    expect(link.status).toBe('expire_pending');
    expect(paymentRows()).toHaveLength(0);

    recordExternalPayment.mockResolvedValueOnce({ success: false, error: 'Posting unavailable' } as any);
    await expect(service.processWebhookEvent(checkoutSessionCompleted({ eventId: 'evt_failed' })))
      .resolves.toMatchObject({ success: false });
    expect(link.status).toBe('expire_pending');

    await expect(service.processWebhookEvent(checkoutSessionCompleted())).resolves.toMatchObject({ success: true });
    expect(link.status).toBe('completed');
    expect(paymentRows()).toHaveLength(1);
  });

  it('recovers a held checkout when the sibling PaymentIntent webhook posts first', async () => {
    store.algaPayEnabled = true;
    const link = {
      invoice_id: INVOICE, external_link_id: 'cs_live_1', provider_type: 'stripe',
      status: 'expire_pending', amount: 100, currency: 'USD',
    };
    const otherLink = { ...link, external_link_id: 'cs_other' };
    store.tables.invoice_payment_links = [link, otherLink];
    const retirement = service as unknown as {
      provider: unknown;
      confirmProviderExpiration(row: typeof link): Promise<void>;
    };
    retirement.provider = {
      providerType: 'stripe',
      expirePaymentLink: vi.fn().mockRejectedValue(new Error('Session is already closed')),
      getPaymentLinkStatus: vi.fn().mockResolvedValue({
        status: 'succeeded', paymentId: PAYMENT_INTENT, amount: link.amount, currency: link.currency,
        metadata: { tenant_id: TENANT, invoice_id: INVOICE },
        checkout: {
          sessionId: link.external_link_id, status: 'complete', paymentStatus: 'paid',
          metadata: { tenant_id: TENANT, invoice_id: INVOICE },
        },
      }),
    };

    await expect(service.processWebhookEvent(paymentIntentSucceeded())).resolves.toMatchObject({ success: true });
    await retirement.confirmProviderExpiration(link);
    expect(link.status).toBe('completed');
    expect(otherLink.status).toBe('expire_pending');
    expect(paymentRows()).toHaveLength(1);
  });

  it.each([true, false])('retains a checkout after failed ledger posting and an expiration event with AlgaPay enabled=%s', async (enabled) => {
    store.algaPayEnabled = enabled;
    const link = { invoice_id: INVOICE, link_id: 'link-1', external_link_id: 'cs_live_1', provider_type: 'stripe', status: 'active' };
    store.tables.invoice_payment_links = [link];
    const provider = vi.fn().mockResolvedValue({ status: 'succeeded', paymentId: PAYMENT_INTENT });
    (service as any).provider = { providerType: 'stripe', getPaymentLinkStatus: provider };
    recordExternalPayment.mockResolvedValueOnce({ success: false, error: 'Posting unavailable' } as any);

    await expect(service.processWebhookEvent(checkoutSessionCompleted({ eventId: 'evt_failed' })))
      .resolves.toMatchObject({ success: false });
    expect(link.status).toBe(enabled ? 'expire_pending' : 'completed');
    // An expiry for a session with an intent is insufficient when its debit remains unposted.
    await service.processWebhookEvent(webhookEvent({
      eventId: 'evt_expired', eventType: 'checkout.session.expired', externalLinkId: link.external_link_id, status: 'cancelled',
    }));
    expect(link.status).toBe(enabled ? 'expire_pending' : 'completed');
    expect(provider).toHaveBeenCalledTimes(enabled ? 1 : 0);
    expect(paymentRows()).toHaveLength(0);

    await expect(service.processWebhookEvent(checkoutSessionCompleted())).resolves.toMatchObject({ success: true });
    expect(link.status).toBe('completed');
    expect(paymentRows()).toHaveLength(1);
  });

  it.each([true, false])('checks the persisted cached checkout amount with AlgaPay enabled=%s', async (enabled) => {
    store.algaPayEnabled = enabled;
    Object.assign(store.tables.invoices[0], {
      finalized_at: '2026-01-01', total_amount: 15_000, credit_applied: 5_000,
    });
    const link = {
      invoice_id: INVOICE, link_id: 'local-uuid', external_link_id: 'cs_live_1', currency: 'USD', status: 'active', amount: 15_000, expires_at: '2099-01-01', url: 'https://checkout.example.test/old',
    };
    store.tables.invoice_payment_links = [link];
    (service as any).provider = { getPaymentLinkStatus: vi.fn(async () => ({
      amount: link.amount,
      currency: link.currency,
      checkout: { sessionId: link.external_link_id, status: 'open', paymentStatus: 'unpaid', metadata: { tenant_id: TENANT, invoice_id: INVOICE } },
    })) };

    expect(await service.getActivePaymentLink(INVOICE)).toEqual(enabled ? null : link);
    Object.assign(link, { amount: 10_000, url: 'https://checkout.example.test/current' });
    expect(await service.getActivePaymentLink(INVOICE)).toEqual(link);
  });

  it('records once when payment_intent.succeeded arrives before checkout.session.completed', async () => {
    store.recoveredCredit = true;
    const first = await service.processWebhookEvent(paymentIntentSucceeded());
    expect(first).toMatchObject({ success: true, paymentRecorded: true });
    expect(store.tables.invoices[0].status).toBe('paid');

    const second = await service.processWebhookEvent(checkoutSessionCompleted());

    expect(second).toMatchObject({ success: true, paymentRecorded: false, invoiceId: INVOICE });
    expect(second.error).toBeUndefined();
    expect(paymentRows()).toHaveLength(1);
    // The duplicate never reaches the AR landing at all.
    expect(recordExternalPayment).toHaveBeenCalledTimes(1);
    expect(webhookRow('evt_cs')).toMatchObject({ processed: true, processing_status: 'completed' });
    // The sibling event completes only its own Checkout Session.
    expect(store.tables.invoice_payment_links[0].status).toBe('completed');
    expect(store.tables.invoice_payment_links[1].status).toBe('active');
  });

  it('records once in the reverse order (checkout.session.completed first)', async () => {
    const first = await service.processWebhookEvent(checkoutSessionCompleted());
    expect(first).toMatchObject({ success: true, paymentRecorded: true });

    const second = await service.processWebhookEvent(paymentIntentSucceeded());

    expect(second).toMatchObject({ success: true, paymentRecorded: false, invoiceId: INVOICE });
    expect(paymentRows()).toHaveLength(1);
    expect(recordExternalPayment).toHaveBeenCalledTimes(1);
    expect(webhookRow('evt_pi')).toMatchObject({ processed: true, processing_status: 'completed' });
  });

  it('preserves active links when a completion has no session ID', async () => {
    store.recoveredCredit = true;
    expect(await service.processWebhookEvent(checkoutSessionCompleted({ externalLinkId: undefined })))
      .toMatchObject({ success: true, paymentRecorded: true });
    expect(store.tables.invoice_payment_links.map((link) => link.status)).toEqual(['active', 'active']);
  });

  it('ignores a same-reference refund row when deciding the payment already landed', async () => {
    // handleChargeRefunded writes a negative invoice_payments row under the same
    // PaymentIntent reference; that must not mask a genuine status rejection.
    store.tables.invoices[0].status = 'cancelled';
    rows('invoice_payments').push({
      payment_id: 'pay-refund',
      invoice_id: INVOICE,
      amount: -100,
      payment_method: 'stripe',
      reference_number: PAYMENT_INTENT,
    });

    const result = await service.processWebhookEvent(checkoutSessionCompleted());

    expect(result).toMatchObject({ success: false });
    expect(result.error).toContain('cancelled');
  });

  it('still rejects an invoice paid by a different payment intent and files the event as failed', async () => {
    store.tables.invoices[0].status = 'paid';
    rows('invoice_payments').push({
      payment_id: 'pay-other',
      invoice_id: INVOICE,
      amount: 100,
      payment_method: 'stripe',
      reference_number: 'pi_some_other_intent',
    });

    const result = await service.processWebhookEvent(checkoutSessionCompleted());

    expect(result).toMatchObject({ success: false });
    expect(result.error).toBe('Cannot accept payment for invoice with status: paid');
    expect(recordExternalPayment).not.toHaveBeenCalled();
    expect(paymentRows()).toHaveLength(1);

    // The stored row must agree with the processed:false answer sent to Stripe.
    expect(webhookRow('evt_cs')).toMatchObject({
      processed: false,
      processing_status: 'failed',
      processing_error: 'Cannot accept payment for invoice with status: paid',
    });
  });
});
