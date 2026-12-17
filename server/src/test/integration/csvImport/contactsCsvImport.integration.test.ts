/**
 * Contacts CSV import through the background job, on a real database. Emails, phones, locations and tags have
 * their own suites (contactCsvPhoneImportExport, contactLocationsCsv); this one covers matching, updates and
 * the isolation of bad rows.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { captureCsvImportJobs, runCsvImport } from '../../../../test-utils/csvImportHarness';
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
    runCsvImport(db, { tenant, userId, entityType: 'contacts', rows, updateExisting });
  const outcomes = (result: Awaited<ReturnType<typeof run>>) => result.rows.map((row) => row.outcome);

  beforeAll(async () => {
    db = await createTestDbConnection();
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
  beforeEach(() => { captureCsvImportJobs(); ref.events.length = 0; });

  it('links the client a row names, and imports without one when the name matches nothing', async () => {
    const result = await run([
      { full_name: 'Alice', email: 'alice@x.example', client: 'Acme' },
      { full_name: 'Bob', email: 'bob@x.example', client: 'acme' },
    ]);
    expect(outcomes(result)).toEqual(['created', 'created']);
    expect((await contact('alice@x.example')).client_id).toBe(clientId);
    expect((await contact('bob@x.example')).client_id).toBeNull();
    expect(ref.events.filter((event) => event.eventType === 'CONTACT_CREATED')).toHaveLength(2);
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

  it('refuses a row whose addresses belong to several contacts', async () => {
    await run([{ full_name: 'E1', email: 'e1@x.example' }, { full_name: 'E2', email: 'e2@x.example' }]);
    const result = await run([{
      full_name: 'E', email: 'e1@x.example', additional_email_addresses: [{ email_address: 'e2@x.example', canonical_type: 'work', display_order: 0 }],
    }], true);
    expect(result.rows[0]).toMatchObject({ outcome: 'failed', message_key: 'msp/contacts:errors.contact.importMultipleMatches' });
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
    ]);
    expect(outcomes(result)).toEqual(['failed', 'failed', 'failed', 'failed', 'failed', 'created']);
    expect(result.rows.slice(0, 4).map((row) => row.message_key)).toEqual([
      'msp/contacts:errors.contact.fullNameRequired',
      'msp/contacts:errors.contact.importEmailInvalid',
      'msp/contacts:errors.contact.phoneNumberInvalid',
      'msp/contacts:errors.contact.phoneCountryRequired',
    ]);
    const { contact_name_id } = await contact('g6@x.example');
    expect(await db('contact_phone_numbers').where({ tenant, contact_name_id }).first()).toMatchObject({ phone_number: '+12125550107', extension: '9' });
  });
});
