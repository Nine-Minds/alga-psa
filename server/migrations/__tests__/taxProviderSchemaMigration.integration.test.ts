import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Knex } from 'knex';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../test-utils/dbConfig';

const require = createRequire(import.meta.url);
const columnsMigration = require(
  path.resolve(__dirname, '../20261230100000_add_tax_provider_columns.cjs'),
);
const tablesMigration = require(
  path.resolve(__dirname, '../20261230100100_create_tax_provider_tables.cjs'),
);

const NEW_COLUMNS = [
  ['client_tax_settings', 'tax_provider_override'],
  ['invoices', 'tax_provider'],
  ['service_catalog', 'provider_tax_code'],
  ['tenant_settings', 'default_provider_tax_code'],
  ['tenant_settings', 'default_tax_provider'],
] as const;

describe('tax provider schema migrations', () => {
  let db: Knex;
  const tenant = randomUUID();
  const clientId = randomUUID();
  const profileId = randomUUID();
  const serviceTypeId = randomUUID();
  const serviceId = randomUUID();

  async function insertInvoice() {
    const invoiceId = randomUUID();
    const itemId = randomUUID();
    await db('invoices').insert({
      tenant, invoice_id: invoiceId, client_id: clientId, invoice_number: `TAX-${invoiceId}`,
      invoice_date: '2026-12-01', due_date: '2026-12-31', total_amount: 1000, status: 'draft',
    });
    await db('invoice_charges').insert({
      tenant, item_id: itemId, invoice_id: invoiceId, description: 'Line',
      quantity: 1, unit_price: 1000, total_price: 1000,
    });
    return { invoiceId, itemId };
  }

  const document = (invoiceId: string) => ({
    tenant, invoice_id: invoiceId, provider: 'fake', document_code: `DOC-${invoiceId}`,
  });
  const operation = (invoiceId: string, sequence: number, name = 'void') => ({
    ...document(invoiceId), operation: name, sequence_number: sequence,
  });
  const lineResult = (invoiceId: string, itemId: string) => ({
    tenant, invoice_id: invoiceId, item_id: itemId, tax_amount: 89, rate_percent: '8.87500000',
  });
  const rowsFor = (table: string, invoiceId: string) => db(table).where({ tenant, invoice_id: invoiceId });

  // Rows written before the migrations ran, as read just after them.
  const existingRows: Record<string, unknown[]> = {};

  beforeAll(async () => {
    wireLocalTestDbEnv();
    db = await createTestDbConnection({
      databaseName: 'tax_provider_schema_migration_test',
      runSeeds: false,
    });
    // Return to the pre-migration schema so the rows below predate it.
    await tablesMigration.down(db);
    await columnsMigration.down(db);

    await db('tenants').insert({ tenant, client_name: 'Tax MSP', email: `tax-${tenant}@example.com` });
    await db('tenant_settings').insert({ tenant });
    await db('clients').insert({ tenant, client_id: clientId, client_name: 'Client' });
    await db('client_billing_profiles').insert({ tenant, billing_profile_id: profileId, client_id: clientId, name: 'Profile', is_default: true });
    await db('client_tax_settings').insert({ tenant, client_id: clientId, billing_profile_id: profileId });
    await db('service_types').insert({ tenant, id: serviceTypeId, name: 'Type', order_number: 1 });
    await db('service_catalog').insert({
      tenant, service_id: serviceId, service_name: 'Service', billing_method: 'fixed', custom_service_type_id: serviceTypeId,
    });
    await insertInvoice();

    await columnsMigration.up(db);
    await tablesMigration.up(db);
    for (const [table, column] of NEW_COLUMNS) {
      existingRows[`${table}.${column}`] = await db(table).where({ tenant }).select(column);
    }
  }, 600_000);

  afterAll(async () => {
    await db?.destroy();
  });

  it('adds nullable columns with no default and leaves existing rows NULL', async () => {
    for (const [table, column] of NEW_COLUMNS) {
      const info = await db('information_schema.columns')
        .where({ table_schema: 'public', table_name: table, column_name: column })
        .first('is_nullable', 'column_default');
      expect(info, `${table}.${column}`).toEqual({ is_nullable: 'YES', column_default: null });
      expect(existingRows[`${table}.${column}`], `${table}.${column}`).toEqual([{ [column]: null }]);
    }
  });

  it('can be re-run', async () => {
    await columnsMigration.up(db);
    await tablesMigration.up(db);
  });

  it('allows one document per invoice and one operation per position', async () => {
    const { invoiceId } = await insertInvoice();
    await db('tax_provider_documents').insert(document(invoiceId));
    await expect(db('tax_provider_documents').insert({ ...document(invoiceId), provider: 'other' }))
      .rejects.toMatchObject({ code: '23505', constraint: 'tax_provider_documents_pkey' });

    await db('tax_provider_operations').insert(operation(invoiceId, 1, 'calculate'));
    await expect(db('tax_provider_operations').insert(operation(invoiceId, 1)))
      .rejects.toMatchObject({ code: '23505', constraint: 'tax_provider_operations_order_unique' });
    await db('tax_provider_operations').insert(operation(invoiceId, 2));
  });

  it('rejects unknown document statuses and operations', async () => {
    const { invoiceId } = await insertInvoice();
    await expect(db('tax_provider_documents').insert({ ...document(invoiceId), status: 'done' }))
      .rejects.toMatchObject({ code: '23514' });
    await expect(db('tax_provider_operations').insert(operation(invoiceId, 1, 'estimate')))
      .rejects.toMatchObject({ code: '23514' });
  });

  it('removes a line result with its invoice line', async () => {
    const { invoiceId, itemId } = await insertInvoice();
    await db('tax_provider_line_results').insert(lineResult(invoiceId, itemId));
    await db('invoice_charges').where({ tenant, item_id: itemId }).del();
    expect(await rowsFor('tax_provider_line_results', invoiceId)).toEqual([]);
  });

  it('keeps the queued void when the invoice is deleted', async () => {
    const { invoiceId, itemId } = await insertInvoice();
    await db('tax_provider_documents').insert(document(invoiceId));
    await db('tax_provider_line_results').insert(lineResult(invoiceId, itemId));
    await db('tax_provider_operations').insert(operation(invoiceId, 1));

    await db('invoice_charges').where({ tenant, invoice_id: invoiceId }).del();
    await db('invoices').where({ tenant, invoice_id: invoiceId }).del();

    expect(await rowsFor('tax_provider_documents', invoiceId)).toEqual([]);
    expect(await rowsFor('tax_provider_line_results', invoiceId)).toEqual([]);
    expect(await rowsFor('tax_provider_operations', invoiceId)).toMatchObject([{
      operation: 'void', status: 'pending', attempts: 0, provider: 'fake', document_code: `DOC-${invoiceId}`,
    }]);
  });

  it('refuses to roll back while it holds data', async () => {
    const { invoiceId } = await insertInvoice();
    await db('tax_provider_operations').insert(operation(invoiceId, 1));
    await expect(tablesMigration.down(db)).rejects.toThrow('Cannot discard');
    await db('tenant_settings').where({ tenant }).update({ default_tax_provider: 'fake' });
    await expect(columnsMigration.down(db)).rejects.toThrow('tenant_settings.default_tax_provider');
    for (const [table, column] of NEW_COLUMNS) {
      expect(await db.schema.hasColumn(table, column), `${table}.${column}`).toBe(true);
    }
  });
});
