/**
 * Clients CSV import as a job of the migration engine, on a real database: what a row creates, updates, skips and
 * refuses. Defaults and messages are those of the in-request import.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { captureJobs, runImport, useDirectDatabaseEndpoint } from '../../../../test-utils/recordsImportHarness';
import { grantUserPermissions } from '../../../../test-utils/rbacTestHelpers';
import { createTenant, createUser } from '../../../../test-utils/testDataFactory';

const ref = vi.hoisted(() => ({ knex: null as Knex | null, events: [] as any[] }));
vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return { ...actual, createTenantKnex: vi.fn(async (tenant?: string) => ({ knex: ref.knex, tenant })) };
});
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  publishWorkflowEvent: vi.fn(async (event: any) => { ref.events.push(event); }),
}));

const HOOK_TIMEOUT = 900_000;

describe('clients CSV import', () => {
  let db: Knex;
  let tenant: string;
  let userId: string;

  const client = (client_name: string) => db('clients').where({ tenant, client_name }).first();
  const location = async (client_name: string) =>
    db('client_locations').where({ tenant, client_id: (await client(client_name)).client_id });
  const tags = async (client_name: string) => (await db('tag_mappings as tm')
    .join('tag_definitions as td', function () { this.on('td.tag_id', 'tm.tag_id').andOn('td.tenant', 'tm.tenant'); })
    .where({ 'tm.tenant': tenant, 'tm.tagged_id': (await client(client_name)).client_id, 'tm.tagged_type': 'client' })
    .pluck('td.tag_text')).sort();
  const run = (rows: Array<Record<string, unknown>>, updateExisting = false) =>
    runImport(db, { tenant, userId, recordType: 'clients', rows, updateExisting });
  const outcomes = (result: Awaited<ReturnType<typeof run>>) => result.rows.map((row) => row.outcome);

  beforeAll(async () => {
    db = await createTestDbConnection();
    useDirectDatabaseEndpoint();
    ref.knex = db;
    tenant = await createTenant(db, 'CSV clients');
    userId = await createUser(db, tenant);
    await grantUserPermissions(db, tenant, userId, [
      { resource: 'client', action: 'read' }, { resource: 'client', action: 'create' }, { resource: 'client', action: 'update' },
      { resource: 'tag', action: 'create' }, { resource: 'billing', action: 'update' },
    ]);
  }, HOOK_TIMEOUT);
  afterAll(async () => { await db?.destroy(); });
  beforeEach(() => { captureJobs(); ref.events.length = 0; });

  it('creates a client with the defaults of a hand-made one, its location and its tags', async () => {
    await db('default_billing_settings').insert({ tenant, zero_dollar_invoice_handling: 'normal', default_currency_code: 'EUR' })
      .onConflict('tenant').merge({ default_currency_code: 'EUR' });
    const result = await run([{
      client_name: 'Wonderland', website: 'wonderland.example', client_type: 'COMPANY', client_since: '2015-03-01',
      email: 'queen@wonderland.example', phone_number: '(212) 555-0107 ext. 12', city: 'Heart Palace', country: 'United States',
      tags: 'VIP, vip, Royal',
    }]);

    expect(result.job.state).toBe('completed');
    expect(result.counts).toEqual({ planned: 1, created: 1, updated: 0, skipped: 0, failed: 0 });
    expect(result.rows[0]).toMatchObject({ outcome: 'created', messageKey: 'msp/clients:clientsImportDialog.rows.created' });
    const saved = await client('Wonderland');
    expect(saved).toMatchObject({ client_id: result.rows[0].recordId, client_type: 'company', default_currency_code: 'EUR', billing_cycle: 'monthly' });
    expect(saved.url).toContain('wonderland.example');
    expect(saved.properties.website).toBe(saved.url);
    expect((await db.raw('select client_since::text as day from clients where tenant = ? and client_id = ?', [tenant, saved.client_id])).rows[0].day)
      .toBe('2015-03-01');
    expect(await db('client_billing_profiles').where({ tenant, client_id: saved.client_id, is_default: true })).toHaveLength(1);
    expect(await location('Wonderland')).toEqual([expect.objectContaining({
      location_name: 'Main Office', is_default: true, phone: '+12125550107', phone_extension: '12', country_code: 'US', email: 'queen@wonderland.example',
    })]);
    expect(await tags('Wonderland')).toEqual(['Royal', 'VIP']);
  });

  it('refuses a tagged row for an actor without client read and rolls it back', async () => {
    const actorId = await createUser(db, tenant);
    await grantUserPermissions(db, tenant, actorId, [
      { resource: 'client', action: 'create' }, { resource: 'client', action: 'update' },
      { resource: 'tag', action: 'create' },
    ]);
    const result = await runImport(db, {
      tenant, userId: actorId, recordType: 'clients',
      rows: [{ client_name: 'Unreadable CSV client', tags: 'Unwritten tag' }],
    });
    expect(result.rows[0]).toMatchObject({ outcome: 'failed' });
    expect(await client('Unreadable CSV client')).toBeUndefined();
    expect(await db('tag_definitions').where({ tenant, tag_text: 'Unwritten tag' }).first()).toBeUndefined();
  });

  it('announces a new client once, after it is saved', async () => {
    await run([{ client_name: 'Announced' }]);
    const created = ref.events.filter((event) => event.eventType === 'CLIENT_CREATED');
    expect(created).toHaveLength(1);
    expect(created[0].idempotencyKey).toBe(`client_created:${(await client('Announced')).client_id}`);
  });

  it('creates no location for a row without location data', async () => {
    await run([{ client_name: 'Placeless', notes: 'x' }]);
    expect(await location('Placeless')).toEqual([]);
  });

  it('skips an existing name, also within one file, and changes nothing', async () => {
    const result = await run([{ client_name: 'Twice', notes: 'first' }, { client_name: 'Twice', notes: 'second', tags: 'New' }]);
    expect(outcomes(result)).toEqual(['created', 'skipped']);
    expect(result.rows[1]).toMatchObject({ message: 'Client with name Twice already exists', messageParams: { name: 'Twice' } });
    expect(result.rows[1].payload).toMatchObject({ notes: 'second' });
    expect((await client('Twice')).notes).toBe('first');
    expect(await tags('Twice')).toEqual([]);
  });

  it('treats names that differ only in case as one client, unless both spellings already exist', async () => {
    await run([{ client_name: 'Case Co', notes: 'kept' }]);
    const skipped = await run([{ client_name: 'CASE CO' }, { client_name: ' case co ' }]);
    expect(outcomes(skipped)).toEqual(['skipped', 'skipped']);
    expect(skipped.rows[0].message).toBe('Client with name Case Co already exists');
    expect(outcomes(await run([{ client_name: 'case co', notes: 'updated' }], true))).toEqual(['updated']);
    expect(await client('Case Co')).toMatchObject({ notes: 'updated' });

    // Two spellings from before this rule: an exact one is used, any other is ambiguous and changes neither.
    const { client_id, ...copy } = await client('Case Co');
    await db('clients').insert({ ...copy, client_id: db.raw('gen_random_uuid()'), client_name: 'CASE CO', properties: JSON.stringify(copy.properties) });
    const both = await run([{ client_name: 'CASE CO', notes: 'upper' }, { client_name: 'case co', notes: 'lower' }], true);
    expect(outcomes(both)).toEqual(['updated', 'failed']);
    expect(both.rows[1].messageKey).toBe('msp/clients:clientsImportDialog.rows.nameAmbiguous');
    expect((await client('CASE CO')).notes).toBe('upper');
    expect((await client('Case Co')).notes).toBe('updated');
  });

  it('honours inactive, also on update, where an unmapped column changes nothing', async () => {
    await run([{ client_name: 'Dormant', is_inactive: true }, { client_name: 'Awake', is_inactive: false }]);
    expect(await client('Dormant')).toMatchObject({ is_inactive: true });
    await run([{ client_name: 'Dormant', notes: 'n' }], true);
    expect(await client('Dormant')).toMatchObject({ is_inactive: true, notes: 'n' });
    await run([{ client_name: 'Dormant', is_inactive: false }, { client_name: 'Awake', is_inactive: true }], true);
    expect(await client('Dormant')).toMatchObject({ is_inactive: false });
    expect(await client('Awake')).toMatchObject({ is_inactive: true });
  });

  it('imports the same file again as a new import', async () => {
    const rows = [{ client_name: 'Same file', notes: 'n' }];
    expect(outcomes(await run(rows))).toEqual(['created']);
    expect(outcomes(await run(rows))).toEqual(['skipped']);
    expect(outcomes(await run(rows, true))).toEqual(['updated']);
  });

  it('announces an update once, naming the user who imported', async () => {
    await run([{ client_name: 'Changed', notes: 'a' }]);
    ref.events.length = 0;
    await run([{ client_name: 'Changed', notes: 'b' }], true);
    const updated = ref.events.filter((event) => event.eventType === 'CLIENT_UPDATED');
    expect(updated).toHaveLength(1);
    expect(updated[0].ctx.actor).toEqual({ actorType: 'USER', actorUserId: userId });
  });

  it('with "update existing" applies the rows of one name in file order', async () => {
    const result = await run([{ client_name: 'Again', notes: 'first' }, { client_name: 'Again', notes: 'second' }], true);
    expect(outcomes(result)).toEqual(['created', 'updated']);
    expect((await client('Again')).notes).toBe('second');
  });

  it('on update clears mapped blank cells, leaves unmapped columns alone and adds only missing tags', async () => {
    await run([{
      client_name: 'Careful', notes: 'keep', client_since: '2010-01-02', is_tax_exempt: true, is_inactive: 'yes',
      city: 'Old Town', tags: 'VIP',
    }]);
    await run([{ client_name: 'Careful', client_since: '', city: 'New Town', tags: 'vip, Extra' }], true);

    expect(await client('Careful')).toMatchObject({ notes: 'keep', client_since: null, is_tax_exempt: true, is_inactive: true });
    expect(await location('Careful')).toEqual([expect.objectContaining({ city: 'New Town' })]);
    expect(await tags('Careful')).toEqual(['Extra', 'VIP']);
  });

  it('on update leaves alone what a short row lacks, next to a row that fills the column', async () => {
    const stored = { website: 'short.example', client_type: 'individual', client_since: '2010-01-02', notes: 'keep' };
    await run([{ client_name: 'Short', ...stored }, { client_name: 'Blank', ...stored }]);
    const before = await client('Short');
    const result = await run([
      { client_name: 'Long', ...stored },
      { client_name: 'Short', website: undefined, client_type: undefined, client_since: undefined, notes: undefined },
      { client_name: 'Blank', website: '', client_type: '', client_since: '', notes: '' },
    ], true);
    expect(outcomes(result)).toEqual(['created', 'updated', 'updated']);
    const { url, client_type, client_since, notes } = before;
    expect(notes).toBe('keep');
    expect(client_type).toBe('individual');
    expect(await client('Short')).toMatchObject({ url, client_type, client_since, notes });
    expect(await client('Blank')).toMatchObject({ url: '', client_type: 'company', client_since: null, notes: '' });
  });

  it('matches payment terms by key and name, and warns about an unknown one', async () => {
    const result = await run([
      { client_name: 'Term key', payment_terms: 'net_30' },
      { client_name: 'Term unknown', payment_terms: 'whenever' },
    ]);
    expect((await client('Term key')).payment_terms).toBe('net_30');
    expect((await client('Term unknown')).payment_terms || null).toBeNull();
    expect(result.rows[1]).toMatchObject({
      outcome: 'created',
      warnings: [{ key: 'msp/clients:errors.billingProfile.ignoredPaymentTerm', params: { value: 'whenever' } }],
    });
  });

  it('reads a national phone number in the country the row names', async () => {
    await run([{ client_name: 'Bogota Support', phone_number: '300 700 1234', country: 'colombia' }]);
    expect(await location('Bogota Support')).toEqual([expect.objectContaining({ phone: '+573007001234', country_code: 'CO', country_name: 'Colombia' })]);
  });

  it('reads the country of a German file, by its name or its code', async () => {
    const result = await run([
      { client_name: 'Müller GmbH', address_line1: 'Hauptstr. 1', postal_code: '50667', city: 'Köln', country: 'Deutschland', phone_number: '0221 4710999' },
      { client_name: 'Huber KG', city: 'Wien', country: 'Österreich' },
      { client_name: 'Meier AG', city: 'Bern', country: 'CH' },
    ]);
    expect(outcomes(result)).toEqual(['created', 'created', 'created']);
    expect(await location('Müller GmbH')).toEqual([expect.objectContaining({ country_code: 'DE', country_name: 'Germany', phone: '+492214710999' })]);
    expect(await location('Huber KG')).toEqual([expect.objectContaining({ country_code: 'AT', country_name: 'Austria' })]);
    expect(await location('Meier AG')).toEqual([expect.objectContaining({ country_code: 'CH', country_name: 'Switzerland' })]);
  });

  it("gives a row without a country the tenant's own one, and US while that is still the placeholder", async () => {
    await run([{ client_name: 'The MSP itself', city: 'London' }]);
    const own = await client('The MSP itself');
    await db('tenant_companies').insert({ tenant, client_id: own.client_id, is_default: true });
    const ownCountry = (country_code: string, country_name: string) =>
      db('client_locations').where({ tenant, client_id: own.client_id }).update({ country_code, country_name });
    try {
      await ownCountry('GB', 'United Kingdom');
      await run([{ client_name: 'Bloomsbury Chambers', phone_number: '020 7946 0958' }]);
      expect(await location('Bloomsbury Chambers')).toEqual([expect.objectContaining({ country_code: 'GB', phone: '+442079460958' })]);
      await ownCountry('XX', 'Unknown');
      await run([{ client_name: 'Placeholder Tenant Co', city: 'Town' }]);
      expect(await location('Placeholder Tenant Co')).toEqual([expect.objectContaining({ country_code: 'US' })]);
    } finally {
      await db('tenant_companies').where({ tenant, client_id: own.client_id }).delete();
    }
  });

  it('on update adds the first location of a client that had none', async () => {
    await run([{ client_name: 'Unhoused' }]);
    await run([{ client_name: 'Unhoused', address_line1: '1201 Alaskan Way', city: 'Seattle' }], true);
    expect(await location('Unhoused')).toEqual([expect.objectContaining({ address_line1: '1201 Alaskan Way', is_default: true })]);
  });

  it('folds the case of client types on update too', async () => {
    await run([{ client_name: 'Typed', client_type: ' Company ' }]);
    expect((await client('Typed')).client_type).toBe('company');
    await run([{ client_name: 'Typed', client_type: 'INDIVIDUAL' }], true);
    expect((await client('Typed')).client_type).toBe('individual');
  });

  it('overwrites a mapped client-since date and leaves an unmapped one alone', async () => {
    const since = async () => (await db.raw('select client_since::text as day from clients where tenant = ? and client_name = ?', [tenant, 'Tenured'])).rows[0].day;
    await run([{ client_name: 'Tenured', client_since: '2015-06-01' }]);
    await run([{ client_name: 'Tenured', client_since: '2011-03-14' }], true);
    expect(await since()).toBe('2011-03-14');
    await run([{ client_name: 'Tenured', notes: 'n' }], true);
    expect(await since()).toBe('2011-03-14');
  });

  it('matches custom payment terms by name and id, ignores archived ones, and keeps a stored term over an unknown one', async () => {
    const [custom, archived] = [randomUUID(), randomUUID()];
    await db('tenant_payment_terms').insert([
      { tenant, payment_term_id: custom, name: 'Next First', is_active: true, kind: 'next_month_day', days: 1 },
      { tenant, payment_term_id: archived, name: 'Archived', is_active: false, kind: 'days', days: 10 },
    ]);
    const created = await run(['  due ON receipt ', 'NET_7', ' next FIRST ', custom.toUpperCase(), 'Archived']
      .map((payment_terms, index) => ({ client_name: `Term ${index}`, payment_terms })));
    expect(created.rows.map((row) => row.warnings.length)).toEqual([0, 0, 0, 0, 1]);
    expect(await db('clients').where({ tenant }).where('client_name', 'like', 'Term _').orderBy('client_name').pluck('payment_terms'))
      .toEqual(['due_on_receipt', 'net_7', custom, custom, '']);

    const terms = async () => (await client('Term 1')).payment_terms;
    await run([{ client_name: 'Term 1', payment_terms: '' }], true);
    expect(await terms()).toBe('net_7');
    const unknown = await run([{ client_name: 'Term 1', payment_terms: 'Net 45', notes: 'n' }], true);
    expect(unknown.rows[0]).toMatchObject({ outcome: 'updated', warnings: [expect.objectContaining({ params: { value: 'Net 45' } })] });
    expect(await client('Term 1')).toMatchObject({ payment_terms: 'net_7', notes: 'n' });
    await run([{ client_name: 'Term 1', payment_terms: 'net_14' }], true);
    expect(await terms()).toBe('net_14');
  });

  it('gives the structural refusals a key, so the reader gets them in their own language', async () => {
    const long = 'x'.repeat(256);
    const result = await run([
      { client_name: 'Bad website', website: 'n/a' },
      { client_name: 'Strict mail', email: 'a..b@x.example' },
      { client_name: long },
      { client_name: 'Long website', website: `${long}.example` },
      { client_name: 'Long mail', email: `a@${long}.example` },
      { client_name: '   ' },
    ]);
    expect(outcomes(result)).toEqual(Array(6).fill('failed'));
    expect(result.rows.map((row) => [row.messageKey, row.messageParams, row.message])).toEqual([
      ['common:clients.validation.url.structural', undefined, 'Please enter a valid website URL (e.g., apple.com)'],
      ['common:clients.validation.email.structural', undefined, 'Please enter a valid email address'],
      ['msp/clients:clientsImportDialog.rows.nameTooLong', { max: 255 }, 'Client name must be 255 characters or less'],
      ['msp/clients:clientsImportDialog.rows.websiteTooLong', { max: 255 }, 'Website URL must be 255 characters or less'],
      ['msp/clients:clientsImportDialog.rows.emailTooLong', { max: 255 }, 'Email address must be 255 characters or less'],
      ['msp/clients:clientsImportDialog.rows.nameRequired', undefined, 'Client name is required'],
    ]);
  });

  it('fails each bad row by itself with a reason, and imports the rows around it', async () => {
    const result = await run([
      { client_name: 'Good before' },
      { client_name: '' },
      { client_name: 'Bad mail', email: 'nope' },
      { client_name: 'Bad country', country: 'Narnia' },
      { client_name: 'Bad phone', phone_number: '1.23457E+11' },
      { client_name: 'Bad date', client_since: '2015-02-30' },
      { client_name: 'Bad type', client_type: 'weird' },
      { client_name: 'Bad manager', account_manager_id: 'not-a-uuid' },
      { client_name: 'Good after' },
    ]);
    expect(outcomes(result)).toEqual(['created', ...Array(7).fill('failed'), 'created']);
    expect(result.rows.slice(1, 8).map((row) => row.message)).toEqual([
      'Client name is required',
      'Please enter a valid email address',
      'Unknown country: Narnia',
      'Please enter a valid phone number',
      'Client since must be a date in YYYY-MM-DD form',
      "Client type must be 'company' or 'individual'",
      'This row contains a value that cannot be saved',
    ]);
    expect(result.rows.map((row) => row.message).join()).not.toMatch(/insert into|uuid/i);
    expect(result.rows.filter((row) => !row.messageKey)).toEqual([]);
    expect(await db('clients').where({ tenant }).where('client_name', 'like', 'Bad %')).toEqual([]);
    expect(result.job.state).toBe('completed_with_errors');
    expect(result.counts).toEqual({ planned: 9, created: 2, updated: 0, skipped: 0, failed: 7 });
  });
});
