import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { IContact } from '@alga-psa/types';

const testState = vi.hoisted(() => ({
  tenant: 'test-tenant',
  userId: 'test-user',
  trx: undefined as any,
  createTenantKnexMock: vi.fn(),
  withTransactionMock: vi.fn(),
  createTagMock: vi.fn(),
  publishWorkflowEventMock: vi.fn(),
  createContactMock: vi.fn(),
  updateContactMock: vi.fn(),
  getContactByIdMock: vi.fn(),
  assertRecordCreateAllowedMock: vi.fn(),
}));

// The client-scope create gate needs a real connection; its decisions are covered by the T008 integration test.
vi.mock('@alga-psa/authorization/recordCreateAuthorization', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  assertRecordCreateAllowed: testState.assertRecordCreateAllowedMock,
}));

// createContactAs checks contact:create through the canonical RBAC module; grant it so the import logic runs.
vi.mock('@alga-psa/authorization/rbac', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  hasPermission: vi.fn(async () => true),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => (...args: any[]) =>
    action({ user_id: testState.userId, user_type: 'internal', tenant: testState.tenant }, { tenant: testState.tenant }, ...args),
  withOptionalAuth: (action: any) => (...args: any[]) =>
    action({ user_id: testState.userId, user_type: 'internal', tenant: testState.tenant }, { tenant: testState.tenant }, ...args),
}));

// Grant the MSP permission gate so the CSV import logic under test actually runs.
vi.mock('../../../../../packages/clients/src/lib/authHelpers', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  assertMspPermission: vi.fn(async () => {}),
  hasMspPermission: vi.fn(async () => true),
}));

vi.mock('@alga-psa/db', async () => {
  const actual = await vi.importActual<any>('@alga-psa/db');
  return {
    ...actual,
    createTenantKnex: testState.createTenantKnexMock,
    withTransaction: testState.withTransactionMock,
  };
});

vi.mock('@alga-psa/tags/actions', () => ({
  createTag: testState.createTagMock,
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: testState.publishWorkflowEventMock,
  publishEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/shared/models/contactModel', () => ({
  ContactModel: {
    createContact: testState.createContactMock,
    updateContact: testState.updateContactMock,
    getContactById: testState.getContactByIdMock,
  },
}));

import { importContactsFromCSV } from '../../../../../packages/clients/src/actions/contact-actions/contactActions';

type FakeQuery = {
  select: (..._args: any[]) => FakeQuery;
  whereIn: (..._args: any[]) => FakeQuery;
  andWhere: (..._args: any[]) => Promise<any[]>;
  where: (..._args: any[]) => FakeQuery;
  first: () => Promise<any>;
  delete: () => Promise<number>;
  then: (resolve: (value: any[]) => any, reject?: (reason: unknown) => any) => Promise<any>;
  catch: (reject: (reason: unknown) => any) => Promise<any>;
};

function makeQuery(rows: any[] = [], firstRow?: any): FakeQuery {
  const query: FakeQuery = {
    select: () => query,
    whereIn: () => query,
    andWhere: async () => rows,
    where: () => query,
    first: async () => firstRow,
    delete: async () => 0,
    // The lookup chains now end at select().whereIn() and await the builder
    // directly, so it must be thenable and resolve to the row set (matching a
    // knex query builder) rather than relying on a terminal andWhere().
    then: (resolve, reject) => Promise.resolve(rows).then(resolve, reject),
    catch: (reject) => Promise.resolve(rows).catch(reject),
  };
  return query;
}

function makeTrx(config: {
  directMatches?: Array<{ contact_name_id: string }>;
  additionalMatches?: Array<{ contact_name_id: string }>;
  nameMatch?: { contact_name_id: string } | undefined;
}) {
  return ((table: string) => {
    if (table === 'contacts') {
      return makeQuery(config.directMatches ?? [], config.nameMatch);
    }

    if (table === 'contact_additional_email_addresses') {
      return makeQuery(config.additionalMatches ?? [], undefined);
    }

    if (table === 'tag_mappings') {
      return makeQuery([], undefined);
    }

    throw new Error(`Unexpected table ${table}`);
  }) as any;
}

describe('contact CSV import action contract', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    testState.assertRecordCreateAllowedMock.mockResolvedValue(undefined);
    testState.createTenantKnexMock.mockResolvedValue({ knex: {}, tenant: testState.tenant });
    testState.withTransactionMock.mockImplementation(async (_knexLike: any, callback: (trx: any) => Promise<unknown>) =>
      callback(testState.trx)
    );
  });

  it('T029: CSV import creates a contact with primary and additional email rows', async () => {
    testState.trx = makeTrx({});
    testState.createContactMock.mockImplementation(async (input: any) => ({
      contact_name_id: 'contact-created',
      ...input,
      additional_email_addresses: input.additional_email_addresses,
    }));

    const results = await importContactsFromCSV([
      {
        full_name: 'Hybrid CSV Contact',
        email: 'owner@acme.com',
        primary_email_canonical_type: 'work',
        additional_email_addresses: [
          {
            email_address: 'billing@acme.com',
            canonical_type: 'billing',
            custom_type: null,
            display_order: 0,
          },
          {
            email_address: 'alerts@acme.com',
            canonical_type: null,
            custom_type: 'Escalations',
            display_order: 1,
          },
        ],
      } as any,
    ], false);

    expect(testState.createContactMock).toHaveBeenCalledWith(
      expect.objectContaining({
        full_name: 'Hybrid CSV Contact',
        email: 'owner@acme.com',
        primary_email_canonical_type: 'work',
        additional_email_addresses: [
          expect.objectContaining({
            email_address: 'billing@acme.com',
            canonical_type: 'billing',
            custom_type: null,
          }),
          expect.objectContaining({
            email_address: 'alerts@acme.com',
            canonical_type: null,
            custom_type: 'Escalations',
          }),
        ],
      }),
      testState.tenant,
      testState.trx
    );

    expect(results[0]).toMatchObject({
      success: true,
      contact: expect.objectContaining({
        email: 'owner@acme.com',
      }),
    });
  });

  it('normalizes a CSV phone and stores its packed extension separately', async () => {
    testState.trx = makeTrx({});
    testState.createContactMock.mockImplementation(async (input: any) => ({
      contact_name_id: 'contact-created',
      ...input,
    }));

    const results = await importContactsFromCSV([{
      full_name: 'Extension Contact',
      email: 'extension@example.com',
      phone_number: '+1 212 555 0100 ext. 500',
    } as any], false);

    expect(results[0]).toMatchObject({ success: true });
    expect(testState.createContactMock).toHaveBeenCalledWith(
      expect.objectContaining({
        phone_numbers: [expect.objectContaining({
          phone_number: '+12125550100',
          extension: '500',
        })],
      }),
      testState.tenant,
      testState.trx,
    );
  });

  it('refuses a row whose client the create gate rejects, without calling the model', async () => {
    testState.trx = makeTrx({});
    const { RecordCreateDeniedError } = await vi.importActual<any>('@alga-psa/authorization/recordCreateAuthorization');
    testState.assertRecordCreateAllowedMock.mockRejectedValueOnce(new RecordCreateDeniedError('contact', 'contact'));

    const results = await importContactsFromCSV([{
      full_name: 'Out Of Scope Contact',
      email: 'outside@example.com',
    } as any], false);

    expect(testState.assertRecordCreateAllowedMock).toHaveBeenCalledWith(
      testState.trx,
      expect.objectContaining({ tenant: testState.tenant, resourceType: 'contact' }),
      'contact',
    );
    expect(results[0]).toMatchObject({ success: false });
    expect(testState.createContactMock).not.toHaveBeenCalled();
  });

  it('rejects spreadsheet scientific notation without calling the model', async () => {
    testState.trx = makeTrx({});

    const results = await importContactsFromCSV([{
      full_name: 'Scientific Contact',
      email: 'scientific@example.com',
      phone_number: '5.73007E+11',
    } as any], false);

    expect(results[0]).toMatchObject({
      success: false,
      message: expect.stringContaining('valid phone number'),
    });
    expect(testState.createContactMock).not.toHaveBeenCalled();
  });

  it('rejects a dial code without the leading plus sign', async () => {
    testState.trx = makeTrx({});

    const results = await importContactsFromCSV([{
      full_name: 'Ambiguous Dial Code Contact',
      email: 'ambiguous@example.com',
      phone_number: '1 212 555 0100',
    } as any], false);

    expect(results[0]).toMatchObject({
      success: false,
      message: expect.stringContaining('starting with +'),
    });
    expect(testState.createContactMock).not.toHaveBeenCalled();
  });

  it('T029: CSV import updates an existing contact with primary and additional email rows', async () => {
    const existingContact: IContact = {
      contact_name_id: 'contact-existing',
      full_name: 'Hybrid CSV Contact',
      client_id: null,
      phone_numbers: [],
      default_phone_number: null,
      default_phone_type: null,
      primary_email_canonical_type: 'work',
      primary_email_custom_type_id: null,
      primary_email_type: 'work',
      additional_email_addresses: [
        {
          contact_additional_email_address_id: 'email-1',
          email_address: 'billing@acme.com',
          normalized_email_address: 'billing@acme.com',
          canonical_type: 'billing',
          custom_email_type_id: null,
          custom_type: null,
          display_order: 0,
        },
      ],
      email: 'owner@acme.com',
      role: null,
      notes: null,
      is_inactive: false,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    testState.trx = makeTrx({
      directMatches: [{ contact_name_id: existingContact.contact_name_id }],
    });
    testState.getContactByIdMock.mockResolvedValue(existingContact);
    testState.updateContactMock.mockImplementation(async (_contactId: string, input: any) => ({
      ...existingContact,
      ...input,
      additional_email_addresses: input.additional_email_addresses,
    }));

    const results = await importContactsFromCSV([
      {
        full_name: 'Hybrid CSV Contact',
        email: 'billing@acme.com',
        primary_email_canonical_type: 'billing',
        additional_email_addresses: [
          {
            email_address: 'owner@acme.com',
            canonical_type: 'work',
            custom_type: null,
            display_order: 0,
          },
          {
            email_address: 'alerts@acme.com',
            canonical_type: null,
            custom_type: 'Escalations',
            display_order: 1,
          },
        ],
        role: 'Billing Owner',
      } as any,
    ], true);

    expect(testState.updateContactMock).toHaveBeenCalledWith(
      existingContact.contact_name_id,
      expect.objectContaining({
        full_name: 'Hybrid CSV Contact',
        email: 'billing@acme.com',
        primary_email_canonical_type: 'billing',
        additional_email_addresses: [
          expect.objectContaining({
            email_address: 'alerts@acme.com',
            canonical_type: null,
            custom_type: 'Escalations',
          }),
          expect.objectContaining({
            email_address: 'billing@acme.com',
            canonical_type: 'billing',
            custom_type: null,
          }),
        ],
        role: 'Billing Owner',
      }),
      testState.tenant,
      testState.trx,
      expect.objectContaining({ source: 'csv_import' })
    );

    expect(results[0]).toMatchObject({
      success: true,
      contact: expect.objectContaining({
        email: 'billing@acme.com',
        role: 'Billing Owner',
      }),
    });
  });

  it('a mapped but blank Work arrangement cell clears the stored arrangement', async () => {
    const existingContact = {
      contact_name_id: 'contact-remote',
      full_name: 'Remote CSV Contact',
      client_id: null,
      phone_numbers: [],
      additional_email_addresses: [],
      email: 'remote@acme.com',
      role: null,
      notes: null,
      is_inactive: false,
      work_arrangement: 'remote',
    } as unknown as IContact;

    testState.trx = makeTrx({ directMatches: [{ contact_name_id: existingContact.contact_name_id }] });
    testState.getContactByIdMock.mockResolvedValue(existingContact);
    testState.updateContactMock.mockImplementation(async (_contactId: string, input: any) => ({
      ...existingContact,
      ...input,
    }));

    // contactCsvImportPayload turns a mapped, blank cell into null; the action must pass that null
    // through so the arrangement actually clears instead of silently keeping "remote".
    const results = await importContactsFromCSV([
      { full_name: 'Remote CSV Contact', email: 'remote@acme.com', work_arrangement: null } as any,
    ], true);

    expect(results[0]).toMatchObject({ success: true });
    expect(testState.updateContactMock.mock.calls[0][1]).toMatchObject({ work_arrangement: null });
  });

  it('leaves the stored work arrangement alone when the column is not mapped', async () => {
    const existingContact = {
      contact_name_id: 'contact-hybrid',
      full_name: 'Hybrid Only Contact',
      client_id: null,
      phone_numbers: [],
      additional_email_addresses: [],
      email: 'hybrid@acme.com',
      role: null,
      notes: null,
      is_inactive: false,
      work_arrangement: 'hybrid',
    } as unknown as IContact;

    testState.trx = makeTrx({ directMatches: [{ contact_name_id: existingContact.contact_name_id }] });
    testState.getContactByIdMock.mockResolvedValue(existingContact);
    testState.updateContactMock.mockImplementation(async (_contactId: string, input: any) => ({
      ...existingContact,
      ...input,
    }));

    const results = await importContactsFromCSV([
      { full_name: 'Hybrid Only Contact', email: 'hybrid@acme.com' } as any,
    ], true);

    expect(results[0]).toMatchObject({ success: true });
    expect(testState.updateContactMock.mock.calls[0][1].work_arrangement).toBeUndefined();
  });
});
