/**
 * Salesbuildr must receive the rate AlgaPSA would put on its own quote today.
 * Both figures are produced here, from the same rows on a real migrated
 * database: one by creating a quote line, one by the sync's own reader.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { tenantDb } from '@alga-psa/db';
import Quote from '@alga-psa/billing/models/quote';
import QuoteItem from '@alga-psa/billing/models/quoteItem';
import { effectiveRates, publishedPriceBookIds } from '@alga-psa/ee-salesbuildr/lib/sources';
import { createTestDbConnection } from '@main-test-utils/dbConfig';

const today = new Date().toISOString().slice(0, 10);
const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
const past = '2020-01-01';

let db: Knex;
let tenant: string;
let clientId: string;
let serviceTypeId: string;

const table = (name: string) => tenantDb(db, tenant).table(name);

beforeAll(async () => {
  db = await createTestDbConnection();
  const client = await db('clients').first('tenant', 'client_id');
  tenant = client.tenant;
  clientId = client.client_id;
  serviceTypeId = (await table('service_types').first('id')).id;
}, 300_000);
afterAll(() => db?.destroy());

async function setCurrency(code: string) {
  const updated = await table('default_billing_settings').update({ default_currency_code: code });
  if (!updated) await table('default_billing_settings').insert({ tenant, default_currency_code: code });
}

async function product(defaultRate: number, prices: Array<Record<string, unknown>>) {
  const serviceId = randomUUID();
  await table('service_catalog').insert({
    tenant, service_id: serviceId, service_name: `Parity ${serviceId}`, item_kind: 'product', billing_method: 'usage',
    custom_service_type_id: serviceTypeId, unit_of_measure: 'each', default_rate: defaultRate, is_active: true,
  });
  for (const price of prices) {
    await table('service_prices').insert({ tenant, service_id: serviceId, currency_code: 'USD', effective_date: '1970-01-01', display_order: 0, ...price });
  }
  return serviceId;
}

/** The price a quote line gets when the author types none, or null when AlgaPSA asks for one. */
async function quoted(serviceId: string, currency: string): Promise<number | null> {
  return db.transaction(async (trx) => {
    const quote = await Quote.create(trx, tenant, {
      client_id: clientId, title: 'Parity', quote_date: `${today}T00:00:00.000Z`, valid_until: `${tomorrow}T00:00:00.000Z`,
      subtotal: 0, discount_total: 0, tax: 0, total_amount: 0, currency_code: currency, is_template: false,
    } as any);
    try {
      const item = await QuoteItem.create(trx, tenant, {
        quote_id: quote.quote_id, service_id: serviceId, quantity: 1, description: 'x', is_optional: false, is_selected: true, is_recurring: false,
      } as any);
      return Number(item.unit_price);
    } catch (error) {
      if (/no applicable catalog rate/.test((error as Error).message)) return null;
      throw error;
    }
  });
}

async function sent(serviceId: string, currency: string): Promise<number | null> {
  const item = await table('service_catalog').where({ service_id: serviceId }).first();
  const rates = await effectiveRates(db, tenant, [item], { currency, today, publishedBooks: await publishedPriceBookIds(db, tenant) });
  return rates.get(serviceId) ?? null;
}

async function priceBook(status: string, effective_date: string) {
  const price_book_id = randomUUID();
  await table('catalog_price_books').insert({ tenant, price_book_id, name: `Book ${price_book_id}`, status, effective_date });
  return price_book_id;
}

describe('price parity with quotes', () => {
  it.each<[string, string, () => Promise<string>, number | null]>([
    ['no price when the legacy default is zero and there is no price row', 'USD', () => product(0, []), null],
    ['the legacy catalog rate when there is no price row', 'USD', () => product(1500, []), 1500],
    ['the latest dated price, not a future one', 'USD', () => product(1, [{ rate: 1000 }, { rate: 2000, effective_date: past }, { rate: 9000, effective_date: tomorrow }]), 2000],
    ['no price once it is retired', 'USD', () => product(1500, [{ rate: 1000 }, { rate: 1000, effective_date: past, is_retired: true }]), null],
    ['no price when the primary price is in another currency', 'USD', () => product(1500, [{ rate: 1400, currency_code: 'EUR' }]), null],
    ['a published price book and never a draft', 'USD', async () => product(1, [
      { rate: 1000 },
      { rate: 3000, effective_date: '2021-01-01', price_book_id: await priceBook('scheduled', '2021-01-01') },
      { rate: 7777, effective_date: '2022-01-01', price_book_id: await priceBook('draft', '2022-01-01') },
    ]), 3000],
    ['a currency without minor units', 'JPY', () => product(1, [{ rate: 1500, currency_code: 'JPY' }]), 1500],
    ['a price of zero, which is a price', 'USD', () => product(900, [{ rate: 0 }]), 0],
  ])('sends %s', async (_name, currency, create, expected) => {
    await setCurrency(currency);
    const serviceId = await create();
    expect([await sent(serviceId, currency), await quoted(serviceId, currency)]).toEqual([expected, expected]);
  }, 30_000);
});
