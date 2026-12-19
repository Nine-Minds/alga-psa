/**
 * Contacts CSV import as a job of the migration engine, on a real database: matching, updates, linked records and
 * the isolation of bad rows.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { captureJobs, runImport, useDirectDatabaseEndpoint } from '../../../../test-utils/recordsImportHarness';
import { ContactModel } from '@alga-psa/shared/models/contactModel';
import { grantUserPermissions } from '../../../../test-utils/rbacTestHelpers';
import { createClient, createTenant, createUser } from '../../../../test-utils/testDataFactory';

const ref = vi.hoisted(() => ({ knex: null as Knex | null, events: [] as any[] }));
vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return { ...actual, createTenantKnex: vi.fn(async (tenant?: string) => ({ knex: ref.knex, tenant })) };
});
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  publishWorkflowEvent: vi.fn(async (event: any) => { ref.events.push(event); }),
}));

describe('contacts CSV import', () => {
  let db: Knex;
  let tenant: string;
  let userId: string;
  let clientId: string;

  const contact = (email: string) => db('contacts').where({ tenant, email }).first();
  const run = (rows: Array<Record<string, unknown>>, updateExisting = false) =>
    runImport(db, { tenant, userId, recordType: 'contacts', rows, updateExisting });
  const outcomes = (result: Awaited<ReturnType<typeof run>>) => result.rows.map((row) => row.outcome);

  beforeAll(async () => {
    db = await createTestDbConnection();
    useDirectDatabaseEndpoint();
    ref.knex = db;
    tenant = await createTenant(db, 'CSV contacts');
    userId = await createUser(db, tenant);
    clientId = await createClient(db, tenant, 'Acme');
    await grantUserPermissions(db, tenant, userId, [
      { resource: 'contact', action: 'create' }, { resource: 'contact', action: 'update' },
      { resource: 'client', action: 'read' }, { resource: 'tag', action: 'create' },
    ]);
  }, 900_000);
  afterAll(async () => { await db?.destroy(); });
  beforeEach(() => { captureJobs(); ref.events.length = 0; });

  it('links the client a row names, and imports without one when the name matches nothing', async () => {
    const result = await run([
      { full_name: 'Alice', email: 'alice@x.example', client: 'Acme' },
      { full_name: 'Bob', email: 'bob@x.example', client: 'Acme Ltd' },
      { full_name: 'Ada', email: 'ada@x.example', client: 'ACME' },
    ]);
    expect(outcomes(result)).toEqual(['created', 'created', 'created']);
    expect((await contact('alice@x.example')).client_id).toBe(clientId);
    expect((await contact('bob@x.example')).client_id).toBeNull();
    expect((await contact('ada@x.example')).client_id).toBe(clientId);
    expect(ref.events.filter((event) => event.eventType === 'CONTACT_CREATED')).toHaveLength(3);
  });

  it('skips a match by email, then by name within the client, also within one file', async () => {
    const result = await run([
      { full_name: 'Cara', email: 'Cara@x.example', client: 'Acme' },
      { full_name: 'Someone else', email: 'cara@X.example' },
      { full_name: 'Cara', email: 'other@x.example', client: 'Acme' },
      { full_name: 'Cara', email: 'third@x.example' },
    ]);
    expect(outcomes(result)).toEqual(['created', 'skipped', 'skipped', 'created']);
    expect(result.rows[1].message).toBe('Contact with this email already exists: cara@x.example');
    expect(result.rows[2].message).toBe('Contact with this name already exists: Cara');
    expect(await contact('other@x.example')).toBeUndefined();
  });

  it('on update keeps role and notes of blank cells, and clears only a mapped blank work arrangement', async () => {
    await run([{ full_name: 'Dee', email: 'dee@x.example', role: 'Lead', notes: 'n', work_arrangement: 'remote' }]);
    await run([{ full_name: 'Dee D.', email: 'dee@x.example', role: '', notes: '' }], true);
    expect(await contact('dee@x.example')).toMatchObject({ full_name: 'Dee D.', role: 'Lead', notes: 'n', work_arrangement: 'remote' });
    await run([{ full_name: 'Dee D.', email: 'dee@x.example', work_arrangement: null }], true);
    expect((await contact('dee@x.example')).work_arrangement).toBeNull();
  });

  it('on update keeps the phones and addresses a short row lacks, and clears those of blank cells', async () => {
    const stored = (name: string) => ({
      full_name: name, email: `${name}@short.example`, phone_number: '+12125550107',
      additional_email_addresses: [{ email_address: `${name}.home@short.example`, canonical_type: 'personal', display_order: 0 }],
    });
    await run([stored('short'), stored('blank')]);
    const result = await run([
      stored('long'),
      { full_name: 'short', email: 'short@short.example', phone_number: undefined, additional_email_addresses: undefined },
      { full_name: 'blank', email: 'blank@short.example', phone_number: '', additional_email_addresses: [] },
    ], true);
    expect(outcomes(result)).toEqual(['created', 'updated', 'updated']);
    const kept = async (index: number) => {
      const where = { tenant, contact_name_id: result.rows[index].recordId! };
      return [await db('contact_phone_numbers').where(where).pluck('phone_number'),
        await db('contact_additional_email_addresses').where(where).pluck('email_address')];
    };
    expect(await kept(1)).toEqual([['+12125550107'], ['short.home@short.example']]);
    expect(await kept(2)).toEqual([[], []]);
  });

  it('stores extra addresses, labels, phones, locations and tags, and replaces the tags on update', async () => {
    const locationId = (await db('client_locations').insert({
      tenant, location_id: db.raw('gen_random_uuid()'), client_id: clientId, location_name: 'Warehouse',
      address_line1: '1 Main St', city: 'Town', country_code: 'US', country_name: 'United States', is_active: true,
    }).returning('location_id'))[0].location_id;
    const row = {
      full_name: 'Full', email: 'full@x.example', client: 'Acme', primary_email_canonical_type: 'work',
      additional_email_addresses: [{ email_address: 'full.home@x.example', canonical_type: 'personal', display_order: 0 }],
      phone_number: '+1 212 555 0107', location_names: ['warehouse'], primary_location_name: 'Warehouse', tags: 'One, Two',
    };
    const created = await run([row]);
    expect(created.rows[0]).toMatchObject({ outcome: 'created', warnings: [] });
    const contact_name_id = created.rows[0].recordId!;
    expect(await db('contact_additional_email_addresses').where({ tenant, contact_name_id }).pluck('email_address')).toEqual(['full.home@x.example']);
    expect(await db('contact_phone_numbers').where({ tenant, contact_name_id })).toHaveLength(1);
    expect(await db('contact_locations').where({ tenant, contact_name_id }).first()).toMatchObject({ location_id: locationId, is_primary: true });
    const tags = () => db('tag_mappings as m').join('tag_definitions as d', function () { this.on('d.tenant', 'm.tenant').andOn('d.tag_id', 'm.tag_id'); })
      .where({ 'm.tenant': tenant, 'm.tagged_id': contact_name_id }).orderBy('d.tag_text').pluck('d.tag_text');
    expect(await tags()).toEqual(['One', 'Two']);

    // Matched by its second address. One unknown location undoes the whole row, its tags included.
    const updated = await run([{ full_name: 'Full', email: 'full.home@x.example', client: 'Acme', tags: 'Two, Three', location_names: ['Nowhere'] }], true);
    expect(updated.rows[0]).toMatchObject({ outcome: 'failed', messageKey: 'msp/contacts:errors.contact.importLocationUnknown' });
    expect(await tags()).toEqual(['One', 'Two']);
  });

  it('stores custom email labels, and swaps the primary address for one the contact already has', async () => {
    await run([{
      full_name: 'Hybrid', email: 'owner@h.example', primary_email_canonical_type: 'work',
      additional_email_addresses: [{ email_address: 'billing@h.example', canonical_type: 'billing', custom_type: null, display_order: 0 }],
    }]);
    const swapped = await run([{
      full_name: 'Hybrid', email: 'billing@h.example', primary_email_canonical_type: 'billing', role: 'Billing Owner',
      additional_email_addresses: [
        { email_address: 'owner@h.example', canonical_type: 'work', custom_type: null, display_order: 0 },
        { email_address: 'alerts@h.example', canonical_type: null, custom_type: 'Escalations', display_order: 1 },
      ],
    }], true);
    expect(outcomes(swapped)).toEqual(['updated']);
    const saved = await db.transaction((trx) => ContactModel.getContactById(swapped.rows[0].recordId!, tenant, trx));
    expect(saved).toMatchObject({ email: 'billing@h.example', primary_email_canonical_type: 'billing', role: 'Billing Owner' });
    expect(saved!.additional_email_addresses).toEqual(expect.arrayContaining([
      expect.objectContaining({ email_address: 'alerts@h.example', custom_type: 'Escalations' }),
    ]));
  });

  it('refuses a row whose addresses belong to several contacts', async () => {
    await run([{ full_name: 'E1', email: 'e1@x.example' }, { full_name: 'E2', email: 'e2@x.example' }]);
    const result = await run([{
      full_name: 'E', email: 'e1@x.example', additional_email_addresses: [{ email_address: 'e2@x.example', canonical_type: 'work', display_order: 0 }],
    }], true);
    expect(result.rows[0]).toMatchObject({ outcome: 'failed', messageKey: 'msp/contacts:errors.contact.importMultipleMatches' });
  });

  // Before, one database error undid every row of the file, yet the rows before it were reported as imported.
  it('a database error costs only its own row', async () => {
    const result = await run([
      { full_name: 'F1', email: 'f1@x.example' },
      { full_name: 'F2', email: 'f2@x.example', client_id: 'not-a-uuid' },
      { full_name: 'F3', email: 'f3@x.example' },
    ]);
    expect(outcomes(result)).toEqual(['created', 'failed', 'created']);
    expect(result.rows[1].message).toBe('Could not import this contact. Check required fields and client references.');
    expect(await db('contacts').where({ tenant }).whereIn('email', ['f1@x.example', 'f2@x.example', 'f3@x.example']).pluck('email'))
      .toEqual(expect.arrayContaining(['f1@x.example', 'f3@x.example']));
    expect(await contact('f2@x.example')).toBeUndefined();
  });

  it('gives each invalid row its reason', async () => {
    const result = await run([
      { full_name: ' ', email: 'g1@x.example' },
      { full_name: 'G2', email: 'nope' },
      { full_name: 'G3', email: 'g3@x.example', phone_number: '1.23457E+11' },
      { full_name: 'G4', email: 'g4@x.example', phone_number: '(212) 555-0107' },
      { full_name: 'G5', email: 'g5@x.example', work_arrangement: 'moonbase' },
      { full_name: 'G6', email: 'g6@x.example', phone_number: '+1 212 555 0107 ext. 9' },
      { full_name: 'G7' },
      {
        full_name: 'G8',
        email: 'g8@x.example',
        additional_email_addresses: ['On call', ' on  CALL'].map((custom_type, index) => (
          { email_address: `g8.${index}@x.example`, canonical_type: null, custom_type, display_order: index })),
      },
      // Nothing a file can contain: the model's own English refusal, without its field path.
      { full_name: 'G9', email: 'g9@x.example', additional_email_addresses: [{ email_address: 'g9.1@x.example', display_order: 0 }] },
    ]);
    expect(outcomes(result)).toEqual(['failed', 'failed', 'failed', 'failed', 'failed', 'created', 'failed', 'failed', 'failed']);
    expect(result.rows.filter((row) => row.outcome === 'failed').map((row) => row.messageKey)).toEqual([
      'msp/contacts:errors.contact.fullNameRequired',
      'msp/contacts:errors.contact.importEmailInvalid',
      'msp/contacts:errors.contact.phoneNumberInvalid',
      'msp/contacts:errors.contact.phoneCountryRequired',
      'msp/contacts:errors.contact.importWorkArrangementInvalid',
      'msp/contacts:contactsImportDialog.errors.emailRequired',
      'msp/contacts:errors.contact.importEmailLabelRepeated',
      'msp/contacts:errors.contact.importRowFailed',
    ]);
    const { contact_name_id } = await contact('g6@x.example');
    expect(await db('contact_phone_numbers').where({ tenant, contact_name_id }).first()).toMatchObject({ phone_number: '+12125550107', extension: '9' });
  });
});
