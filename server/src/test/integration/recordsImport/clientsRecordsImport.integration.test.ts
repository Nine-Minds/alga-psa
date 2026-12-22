/**
 * Clients CSV import as a job of the migration engine, on a real database: what a row creates, updates, skips and
 * refuses. Defaults and messages are those of the in-request import.
 */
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
      { resource: 'client', action: 'create' }, { resource: 'client', action: 'update' },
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
    expect(await db('clients').where({ tenant }).where('client_name', 'like', 'Bad %')).toEqual([]);
    expect(result.job.state).toBe('completed_with_errors');
    expect(result.counts).toEqual({ planned: 9, created: 2, updated: 0, skipped: 0, failed: 7 });
  });
});
