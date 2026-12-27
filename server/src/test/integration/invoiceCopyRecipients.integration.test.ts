/**
 * Invoice copy recipients against a live schema: who gets a copy, what a save refuses, and that the
 * rows follow their client, billing profile, contact and the address somebody picked.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';

import { createTestDbConnection } from '../../../test-utils/dbConfig';

const state = vi.hoisted(() => ({ knex: null as Knex | null, tenant: '', userId: '', deniedApi: [] as string[] }));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => (...args: any[]) =>
    action({ user_id: state.userId, tenant: state.tenant, user_type: 'internal' }, { tenant: state.tenant }, ...args),
  withOptionalAuth: (action: any) => (...args: any[]) =>
    action({ user_id: state.userId, tenant: state.tenant, user_type: 'internal' }, { tenant: state.tenant }, ...args),
  hasPermission: vi.fn(async () => true),
}));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: state.knex, tenant: state.tenant })),
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/api/middleware/apiContextPermission', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  hasApiContextPermission: vi.fn(async (_context: unknown, resource: string, action: string) =>
    !state.deniedApi.includes(`${resource}:${action}`)),
}));

import { runWithTenant, tenantDb } from '@alga-psa/db';
import { ContactModel, deleteContactCascade } from '@alga-psa/shared/models/contactModel';
import { addContactsToGroup } from '@alga-psa/shared/models/contactGroupMembership';
import {
  INVOICE_COPY_RECIPIENTS_TABLE,
  buildInvoiceCc,
  planInvoiceCopyGroupFill,
  replaceInvoiceCopyRecipients,
  resolveInvoiceCopyRecipients,
  type InvoiceCopyRecipientInput,
} from '@alga-psa/shared/billingClients/invoiceCopyRecipients';
import { ensureClientDefaultBillingProfile } from '@alga-psa/shared/billingClients/billingProfiles';
import { resolveInvoiceBillingRecipient } from '../../../../packages/billing/src/services/invoiceBillingRecipientService';
import { resolveExportCopyEmails } from '../../../../packages/billing/src/adapters/accounting/exportRecipientEmails';
import { executeClientMerge } from '../../../../packages/clients/src/lib/clientMergeEngine';
import { ClientService } from '../../lib/api/services/ClientService';
import { deleteClient } from '../../../../packages/clients/src/actions/clientActions';
import {
  getInvoiceCopyRecipients,
  saveInvoiceCopyRecipients,
} from '../../../../packages/clients/src/actions/invoiceCopyRecipientActions';
import { listClientContactGroups } from '../../../../packages/clients/src/actions/contactGroupActions';
import { deleteClientBillingProfile } from '../../../../packages/clients/src/actions/clientBillingProfileActions';
import { updateContactsForClient } from '../../../../packages/clients/src/actions/contact-actions/contactActions';

const HOOK_TIMEOUT = 300_000;
let db: Knex;
let clientId: string;

const table = (name: string) => tenantDb(db, state.tenant).table(name);
const mail = (prefix: string) => `${prefix}-${uuidv4().slice(0, 8)}@example.com`;

async function insertClient(name = 'Copies'): Promise<string> {
  const id = uuidv4();
  await table('clients').insert({
    tenant: state.tenant, client_id: id, client_name: `${name} ${id.slice(0, 8)}`,
    created_at: db.fn.now(), updated_at: db.fn.now(),
  });
  return id;
}

/** Every client gets a default profile from a trigger or on demand; this adds one beside it. */
async function insertProfile(owner: string, name: string): Promise<string> {
  const id = uuidv4();
  const hasDefault = await table('client_billing_profiles').where({ client_id: owner, is_default: true }).first('billing_profile_id');
  await table('client_billing_profiles').insert({
    tenant: state.tenant, billing_profile_id: id, client_id: owner, name, is_default: !hasDefault, is_active: true,
  });
  return id;
}

async function insertContact(owner: string, name: string, additional: string[] = []): Promise<{ id: string; email: string }> {
  const email = mail(name.toLowerCase());
  const contact = await db.transaction((trx) => ContactModel.createContact({
    full_name: name, email, client_id: owner,
    additional_email_addresses: additional.map((email_address, display_order) => ({
      email_address, canonical_type: 'billing' as const, display_order,
    })),
  } as any, state.tenant, trx));
  return { id: contact.contact_name_id, email };
}

const save = (rows: InvoiceCopyRecipientInput[], options: { owner?: string; profile?: string; noCopies?: boolean } = {}) =>
  db.transaction((trx) => replaceInvoiceCopyRecipients(trx, state.tenant, {
    clientId: options.owner ?? clientId, billingProfileId: options.profile, rows, noCopies: options.noCopies, actorUserId: state.userId,
  }));

const resolve = (options: { owner?: string; profile?: string; to?: string } = {}) =>
  resolveInvoiceCopyRecipients({
    knexOrTrx: db, tenantId: state.tenant, clientId: options.owner ?? clientId,
    billingProfileId: options.profile, toEmail: options.to ?? 'to@example.com',
  });

const cc = async (options: Parameters<typeof resolve>[0] = {}) =>
  buildInvoiceCc((await resolve(options)).copies, undefined, options?.to ?? 'to@example.com').map((entry) => entry.email);

const rowsWhere = (where: Record<string, unknown>) =>
  table(INVOICE_COPY_RECIPIENTS_TABLE).where(where).orderBy('display_order').select('*');

/** A contact save the way the contact form does it: every address, with or without its row id. */
async function saveContact(contactId: string, change: Record<string, unknown>) {
  return db.transaction((trx) => ContactModel.updateContact(contactId, change as any, state.tenant, trx));
}

async function additionalRows(contactId: string) {
  return table('contact_additional_email_addresses').where({ contact_name_id: contactId }).orderBy('display_order')
    .select('contact_additional_email_address_id', 'email_address', 'canonical_type', 'display_order');
}

beforeAll(async () => {
  db = await createTestDbConnection();
  state.knex = db;
  const seededUser = await tenantDb(db, '__test_discovery__')
    .unscoped('users', 'test discovery of a seeded internal user for the invoice copy recipients suite')
    .where({ user_type: 'internal' })
    .first();
  state.tenant = seededUser.tenant;
  state.userId = seededUser.user_id;
}, HOOK_TIMEOUT);

beforeEach(async () => {
  clientId = await insertClient();
});

afterAll(async () => {
  await db?.destroy().catch(() => undefined);
});

describe('which list applies', () => {
  it('uses the client list, a profile list over it, and nothing for a profile that wants no copies', async () => {
    const own = await insertProfile(clientId, 'Own list');
    const inherits = await insertProfile(clientId, 'Inherits');
    const none = await insertProfile(clientId, 'None');
    await save([{ email: 'accountant@example.com', name: 'Accountant' }]);
    await save([{ email: 'site@example.com' }], { profile: own });
    await save([], { profile: none, noCopies: true });

    expect(await resolve()).toMatchObject({ source: 'client', copies: [{ email: 'accountant@example.com', name: 'Accountant', status: 'send' }] });
    expect(await resolve({ profile: own })).toMatchObject({ source: 'profile', copies: [{ email: 'site@example.com' }] });
    expect(await resolve({ profile: inherits })).toMatchObject({ source: 'client', copies: [{ email: 'accountant@example.com' }] });
    expect(await resolve({ profile: none })).toEqual({ source: 'profile_none', copies: [] });
  });

  it('gives an empty list nothing, even when the client has a contact with a billing-typed address', async () => {
    await insertContact(clientId, 'Owner', [mail('owner-billing')]);
    expect(await resolve()).toEqual({ source: 'client', copies: [] });
  });

  it('switches a profile back to copies when a list is saved without the switch', async () => {
    const profile = await insertProfile(clientId, 'Back');
    await save([], { profile, noCopies: true });
    await save([{ email: 'back@example.com' }], { profile });
    expect(await cc({ profile })).toEqual(['back@example.com']);
  });
});

describe('who is sent a copy', () => {
  it('sends a contact to the primary email, or only to the additional address that was picked', async () => {
    const chosen = mail('chosen');
    const contact = await insertContact(clientId, 'Dana', [chosen, mail('never-chosen')]);
    await save([{ contact_name_id: contact.id }]);
    expect(await cc()).toEqual([contact.email]);

    await save([{ contact_name_id: contact.id }, { contact_name_id: contact.id, contact_email_address: chosen.toUpperCase() }]);
    expect(await cc()).toEqual([contact.email, chosen]);
  });

  it('gives an accounting export the same people, and nobody for an invoice without a recipient', async () => {
    const profile = await insertProfile(clientId, 'North');
    await save([{ email: 'AP@example.com' }, { email: 'client@example.com' }]);
    await save([{ email: 'north@example.com' }], { profile });

    const copies = await resolveExportCopyEmails(db, state.tenant, [
      { invoice_id: 'main', client_id: clientId },
      { invoice_id: 'north', client_id: clientId, billing_profile_id: profile },
      { invoice_id: 'nobody', client_id: clientId },
    ], new Map([['main', 'ap@example.com'], ['north', 'ap@example.com'], ['nobody', null]]));

    expect(Object.fromEntries(copies)).toEqual({ main: ['client@example.com'], north: ['north@example.com'] });
  });

  it('drops a copy equal to the To address, whatever its case', async () => {
    await save([{ email: 'Owner@Example.com' }, { email: 'accountant@example.com' }]);
    const resolved = await resolve({ to: 'owner@example.COM' });
    expect(resolved.copies.map((copy) => copy.skipReason)).toEqual(['same_as_to', undefined]);
    expect(await cc({ to: 'owner@example.COM' })).toEqual(['accountant@example.com']);
  });

  it('skips a deactivated contact without forgetting it', async () => {
    const contact = await insertContact(clientId, 'Sleepy');
    await save([{ contact_name_id: contact.id }]);
    await table('contacts').where({ contact_name_id: contact.id }).update({ is_inactive: true });
    expect((await resolve()).copies).toMatchObject([{ status: 'skipped', skipReason: 'inactive_contact' }]);
    await table('contacts').where({ contact_name_id: contact.id }).update({ is_inactive: false });
    expect(await cc()).toEqual([contact.email]);
  });
});

describe('what a save refuses', () => {
  it('refuses duplicates, bad addresses, too many rows and other clients\' contacts, and keeps the old list', async () => {
    const chosen = mail('own');
    const contact = await insertContact(clientId, 'Robin', [chosen]);
    const stranger = await insertContact(await insertClient('Other'), 'Stranger');
    await save([{ email: 'kept@example.com' }]);

    const refused: Array<[InvoiceCopyRecipientInput[], string]> = [
      [[{ email: 'a@example.com' }, { email: ' A@Example.com ' }], 'duplicate'],
      [[{ contact_name_id: contact.id }, { email: contact.email.toUpperCase() }], 'duplicate'],
      [[{ email: 'not-an-address' }], 'invalid_email'],
      [Array.from({ length: 11 }, (_, index) => ({ email: `p${index}@example.com` })), 'limit_exceeded'],
      [[{ contact_name_id: stranger.id }], 'contact_not_on_client'],
      [[{ contact_name_id: contact.id, contact_email_address: 'someone-else@example.com' }], 'address_not_on_contact'],
      [[{ contact_name_id: contact.id, email: 'both@example.com' }], 'invalid_recipient'],
      [[{}], 'invalid_recipient'],
    ];
    for (const [rows, code] of refused) await expect(save(rows), code).rejects.toMatchObject({ code });
    await expect(save([], { noCopies: true })).rejects.toMatchObject({ code: 'no_copies_with_recipients' });
    await expect(save([], { profile: uuidv4() })).rejects.toMatchObject({ code: 'profile_not_on_client' });
    expect(await cc()).toEqual(['kept@example.com']);
  });

  it('keeps the id of a row that stays, and refuses a duplicate at the database too', async () => {
    const [first] = await save([{ email: 'stays@example.com' }]);
    const [, moved] = await save([{ email: 'new@example.com' }, { email: 'stays@example.com', name: 'Named' }]);
    expect(moved).toMatchObject({ recipientId: first.recipientId, name: 'Named' });
    await expect(table(INVOICE_COPY_RECIPIENTS_TABLE).insert({
      tenant: state.tenant, client_id: clientId, email: 'STAYS@example.com',
    })).rejects.toMatchObject({ code: '23505' });
    await expect(table(INVOICE_COPY_RECIPIENTS_TABLE).insert({
      tenant: state.tenant, client_id: clientId,
    })).rejects.toMatchObject({ code: '23514' });
  });
});

describe('the settings actions', () => {
  it('saves a list, reads it back with the contacts to choose from, and explains a refusal', async () => {
    const chosen = mail('settings');
    const contact = await insertContact(clientId, 'Sam', [chosen]);
    const saved = await saveInvoiceCopyRecipients({
      clientId, recipients: [{ contact_name_id: contact.id, contact_email_address: chosen }],
    });
    expect(saved).toMatchObject([{ kind: 'contact', name: 'Sam', email: chosen, status: 'send' }]);
    expect(await getInvoiceCopyRecipients({ clientId })).toMatchObject({
      recipients: [{ contactNameId: contact.id, contactEmailAddress: chosen }],
      candidates: [{ contact_name_id: contact.id, additional_email_addresses: [{ email_address: chosen, canonical_type: 'billing' }] }],
    });
    expect(await saveInvoiceCopyRecipients({ clientId, recipients: [{ email: 'nope' }] })).toMatchObject({
      messageKey: 'msp/clients:errors.invoiceCopyRecipients.invalidEmail', messageParams: { email: 'nope' },
    });
  });

  it('saves a list filled from a contact group, which does not follow the group afterwards', async () => {
    const ana = await insertContact(clientId, 'Ana');
    const bo = await insertContact(clientId, 'Bo');
    const gone = await insertContact(clientId, 'Gone');
    const silent = await insertContact(clientId, 'Silent');
    const later = await insertContact(clientId, 'Later');
    await table('contacts').where({ contact_name_id: gone.id }).update({ is_inactive: true });
    await table('contacts').where({ contact_name_id: silent.id }).update({ email: null });
    const groupId = uuidv4();
    await table('client_portal_visibility_groups').insert({
      tenant: state.tenant, group_id: groupId, client_id: clientId, name: 'Finance', limits_portal_visibility: false,
    });
    const join = (...contactIds: string[]) =>
      db.transaction((trx) => addContactsToGroup(trx, state.tenant, { groupId, contactIds }));
    await join(ana.id, bo.id, gone.id, silent.id);

    const read = await listClientContactGroups(clientId);
    if (!('groups' in read)) throw new Error('The groups could not be read');
    // Ana's address is typed in the list already; a save refuses the same address twice.
    const typed = { email: ana.email.toUpperCase(), name: null };
    const fill = planInvoiceCopyGroupFill([{ contactNameId: null, email: typed.email }], read.groups[0].members);
    expect(fill).toMatchObject({ fits: true, add: [{ contact_name_id: bo.id }], alreadyListed: 1, leftOut: 2 });
    if (!fill.fits) return;

    const recipients = [typed, ...fill.add.map((member) => ({ contact_name_id: member.contact_name_id, contact_email_address: null }))];
    expect(await saveInvoiceCopyRecipients({ clientId, recipients })).toMatchObject([
      { kind: 'address', status: 'send' }, { kind: 'contact', contactNameId: bo.id, email: bo.email, status: 'send' },
    ]);
    expect((await rowsWhere({ client_id: clientId }))[1])
      .toMatchObject({ contact_name_id: bo.id, contact_email_address: null, email: null, name: null });

    await join(later.id);
    expect((await rowsWhere({ client_id: clientId })).map((row) => row.contact_name_id)).toEqual([null, bo.id]);
  });

  it('knows whether an invoice has a main recipient besides what the form edits, as the send does', async () => {
    const defaultProfile = await ensureClientDefaultBillingProfile(db, state.tenant, clientId);
    const profile = await insertProfile(clientId, 'North');
    const active = await insertContact(clientId, 'Active');
    const gone = await insertContact(clientId, 'Gone');
    await table('contacts').where({ contact_name_id: gone.id }).update({ is_inactive: true });
    const locationId = uuidv4();
    await table('client_locations').insert({
      tenant: state.tenant, location_id: locationId, client_id: clientId, address_line1: '1 Main St', city: 'Town',
      country_code: 'US', country_name: 'United States', email: null, is_active: true, is_default: false, is_billing_address: false,
    });

    const setClient = (change: object) => table('clients').where({ client_id: clientId }).update(change);
    const setProfile = (change: object) => table('client_billing_profiles').where({ billing_profile_id: profile }).update(change);
    const setLocation = (change: object) => table('client_locations').where({ location_id: locationId }).update(change);

    const other = async (billingProfileId?: string) => {
      const read = await getInvoiceCopyRecipients({ clientId, billingProfileId });
      if (!('recipients' in read)) throw new Error('The list could not be read');
      const sent = await resolveInvoiceBillingRecipient({ knexOrTrx: db, tenantId: state.tenant, clientId, billingProfileId });
      return { form: read.hasOtherMainRecipient, send: sent.recipientSource };
    };
    // What the client form edits stays empty here, except where the profile inherits it.
    const expectBoth = async (client: string, onProfile: string) => {
      expect(await other()).toEqual({ form: client !== 'none', send: client });
      expect(await other(profile)).toEqual({ form: onProfile !== 'none', send: onProfile });
    };

    await expectBoth('none', 'none');
    await setLocation({ email: 'desk@example.com' });
    await expectBoth('none', 'none');
    await setLocation({ is_default: true });
    await expectBoth('default_location', 'default_location');
    await setLocation({ is_default: false, is_billing_address: true });
    await expectBoth('billing_location', 'billing_location');
    await setLocation({ email: 'not an address' });
    await expectBoth('none', 'none');
    await setLocation({ email: 'desk@example.com', is_active: false });
    await expectBoth('none', 'none');

    await setProfile({ bill_to_location_id: locationId });
    await expectBoth('none', 'profile_location');
    await setProfile({ bill_to_location_id: null, billing_contact_id: gone.id });
    await expectBoth('none', 'none');
    await setProfile({ billing_contact_id: active.id });
    await expectBoth('none', 'profile_billing_contact');
    await setProfile({ billing_contact_id: null });

    await setClient({ billing_contact_id: gone.id });
    expect(await other(profile)).toEqual({ form: false, send: 'none' });
    await setClient({ billing_contact_id: active.id });
    expect(await other(profile)).toEqual({ form: true, send: 'billing_contact' });
    await setClient({ billing_contact_id: null, billing_email: 'ap@example.com' });
    expect(await other(profile)).toEqual({ form: true, send: 'billing_email' });
    // The client form adds its own billing contact and email, which may not be saved yet.
    expect(await other()).toEqual({ form: false, send: 'billing_email' });
    await setClient({ billing_email: null });

    // A generated invoice bills the default profile unless something else applies, so the client form counts it.
    const onDefaultProfile = async (change: object) => {
      await table('client_billing_profiles').where({ billing_profile_id: defaultProfile })
        .update({ billing_email: null, billing_contact_id: null, bill_to_location_id: null, ...change });
      const sent = await resolveInvoiceBillingRecipient({
        knexOrTrx: db, tenantId: state.tenant, clientId, billingProfileId: defaultProfile,
      });
      return { form: (await other()).form, send: sent.recipientSource };
    };
    expect(await onDefaultProfile({})).toEqual({ form: false, send: 'none' });
    expect(await onDefaultProfile({ billing_email: 'not an address' })).toEqual({ form: false, send: 'none' });
    expect(await onDefaultProfile({ billing_contact_id: gone.id })).toEqual({ form: false, send: 'none' });
    expect(await onDefaultProfile({ billing_contact_id: active.id })).toEqual({ form: true, send: 'profile_billing_contact' });
    expect(await onDefaultProfile({ bill_to_location_id: locationId })).toEqual({ form: true, send: 'profile_location' });
    expect(await onDefaultProfile({ billing_email: 'ap@example.com' })).toEqual({ form: true, send: 'profile_billing_email' });
    // The default profile says nothing about another profile's invoices.
    expect(await other(profile)).toEqual({ form: false, send: 'none' });
  });

  it('needs client and billing read to see the list, and client update to change it', async () => {
    const { hasPermission } = await import('@alga-psa/auth');
    vi.mocked(hasPermission).mockImplementation(async (_user: any, _resource: any, action: any) => action !== 'update');
    try {
      expect(await saveInvoiceCopyRecipients({ clientId, recipients: [{ email: 'a@example.com' }] })).toHaveProperty('permissionError');
      vi.mocked(hasPermission).mockImplementation(async (_user: any, resource: any) => resource !== 'billing');
      expect(await getInvoiceCopyRecipients({ clientId })).toHaveProperty('permissionError');
      vi.mocked(hasPermission).mockResolvedValue(false);
      expect(await getInvoiceCopyRecipients({ clientId })).toHaveProperty('permissionError');
    } finally {
      vi.mocked(hasPermission).mockResolvedValue(true);
    }
    expect(await cc()).toEqual([]);
  });
});

describe('the REST service', () => {
  const service = () => {
    const instance = new ClientService();
    vi.spyOn(instance as any, 'getKnex').mockResolvedValue({ knex: db, tenant: state.tenant });
    return instance;
  };
  const context = () => ({ tenant: state.tenant, userId: state.userId }) as any;

  it('reads and replaces both lists, and shows the switch on the profile', async () => {
    const api = service();
    const profile = await insertProfile(clientId, 'North');
    const contact = await insertContact(clientId, 'Ana');

    const saved = await api.setInvoiceCopyRecipients(clientId, [{ contact_name_id: contact.id }, { email: 'books@example.com', name: 'Books' }], context());
    expect(saved.recipients).toEqual([
      expect.objectContaining({ contact_name_id: contact.id, contact_email_address: null, name: 'Ana', email: contact.email, status: 'send', skip_reason: null }),
      expect.objectContaining({ contact_name_id: null, name: 'Books', email: 'books@example.com', status: 'send', skip_reason: null }),
    ]);
    expect(await api.getInvoiceCopyRecipients(clientId, context())).toEqual(saved);
    expect(await api.getBillingProfileInvoiceCopyRecipients(clientId, profile, context())).toEqual({ recipients: [], no_copies: false });

    expect(await api.setBillingProfileInvoiceCopyRecipients(clientId, profile, { recipients: [], no_copies: true }, context()))
      .toEqual({ recipients: [], no_copies: true });
    expect(await api.getBillingProfile(clientId, profile, context())).toMatchObject({ no_invoice_copies: true });
    expect(await cc({ profile })).toEqual([]);
  });

  it('needs billing:read to see either list and billing:update to change it', async () => {
    const api = service();
    const profile = await insertProfile(clientId, 'North');
    await save([{ email: 'kept@example.com' }]);
    const forbidden = { statusCode: 403 };
    try {
      state.deniedApi = ['billing:read'];
      await expect(api.getInvoiceCopyRecipients(clientId, context())).rejects.toMatchObject(forbidden);
      await expect(api.getBillingProfileInvoiceCopyRecipients(clientId, profile, context())).rejects.toMatchObject(forbidden);
      state.deniedApi = ['billing:update'];
      await expect(api.setInvoiceCopyRecipients(clientId, [{ email: 'spy@example.com' }], context())).rejects.toMatchObject(forbidden);
      await expect(api.setBillingProfileInvoiceCopyRecipients(clientId, profile, { recipients: [], no_copies: true }, context()))
        .rejects.toMatchObject(forbidden);
    } finally {
      state.deniedApi = [];
    }
    expect(await cc()).toEqual(['kept@example.com']);
    expect(await cc({ profile })).toEqual(['kept@example.com']);
  });

  it('answers 404 for a client or profile that is not there, and 400 with a code for a refused list', async () => {
    const api = service();
    const foreignProfile = await insertProfile(await insertClient('Other'), 'Theirs');

    await expect(api.getInvoiceCopyRecipients(uuidv4(), context())).rejects.toMatchObject({ statusCode: 404 });
    await expect(api.setBillingProfileInvoiceCopyRecipients(clientId, foreignProfile, { recipients: [] }, context()))
      .rejects.toMatchObject({ statusCode: 404 });
    await expect(api.setInvoiceCopyRecipients(clientId, [{ email: 'a@example.com' }, { email: 'A@example.com' }], context()))
      .rejects.toMatchObject({ statusCode: 400, details: { code: 'duplicate' } });
    expect(await rowsWhere({ client_id: clientId })).toEqual([]);
  });
});

describe('the picked address of a contact', () => {
  it('stays through a save that sends the addresses without their row ids', async () => {
    const chosen = mail('stays');
    const contact = await insertContact(clientId, 'Quinn', [chosen, mail('second')]);
    await save([{ contact_name_id: contact.id, contact_email_address: chosen }]);
    const [before] = await rowsWhere({ contact_name_id: contact.id });

    await saveContact(contact.id, {
      additional_email_addresses: (await additionalRows(contact.id)).map((row: any) => ({
        email_address: row.email_address, canonical_type: row.canonical_type, display_order: row.display_order,
      })),
    });

    expect(await rowsWhere({ contact_name_id: contact.id })).toMatchObject([{ recipient_id: before.recipient_id, contact_email_address: chosen }]);
    expect(await cc()).toEqual([chosen]);
  });

  it('follows a correction, and goes when the address is removed instead of falling back', async () => {
    const contact = await insertContact(clientId, 'Tess', [mail('typo')]);
    const [address] = await additionalRows(contact.id);
    await save([{ contact_name_id: contact.id, contact_email_address: address.email_address }]);

    const corrected = mail('corrected');
    await saveContact(contact.id, { additional_email_addresses: [{ ...address, email_address: corrected }] });
    expect(await cc()).toEqual([corrected]);

    await saveContact(contact.id, { additional_email_addresses: [] });
    expect(await rowsWhere({ contact_name_id: contact.id })).toEqual([]);
    expect(await cc()).toEqual([]);
  });

  it('stays with the address when it becomes the primary email', async () => {
    const chosen = mail('promoted');
    const contact = await insertContact(clientId, 'Uma', [chosen]);
    await save([{ contact_name_id: contact.id, contact_email_address: chosen }]);

    await saveContact(contact.id, {
      email: chosen,
      additional_email_addresses: [{ email_address: contact.email, canonical_type: 'work', display_order: 0 }],
    });

    expect(await rowsWhere({ contact_name_id: contact.id })).toMatchObject([{ contact_email_address: null }]);
    expect(await cc()).toEqual([chosen]);
  });

  it('leaves contacts without copies, and saves without addresses, alone', async () => {
    const chosen = mail('untouched');
    const contact = await insertContact(clientId, 'Vic', [chosen]);
    await save([{ contact_name_id: contact.id, contact_email_address: chosen }]);
    await saveContact(contact.id, { role: 'Owner' });
    expect(await cc()).toEqual([chosen]);
  });
});

describe('no orphans', () => {
  it('goes with a deleted contact and with one that moves to another client', async () => {
    const leaving = await insertContact(clientId, 'Leaving');
    const moving = await insertContact(clientId, 'Moving');
    await save([{ contact_name_id: leaving.id }, { contact_name_id: moving.id }, { email: 'outside@example.com' }]);

    await db.transaction((trx) => deleteContactCascade(trx, state.tenant, leaving.id));
    expect(await cc()).toEqual([moving.email, 'outside@example.com']);

    await saveContact(moving.id, { client_id: await insertClient('New home') });
    expect(await rowsWhere({ client_id: clientId })).toMatchObject([{ email: 'outside@example.com' }]);
    expect(await rowsWhere({ contact_name_id: moving.id })).toEqual([]);
  });

  it('goes with every contact of a bulk move, and stays through a bulk change that moves nobody', async () => {
    const first = await insertContact(clientId, 'First');
    const second = await insertContact(clientId, 'Second');
    await save([{ contact_name_id: first.id }, { contact_name_id: second.id }, { email: 'outside@example.com' }]);

    await updateContactsForClient(clientId, { role: 'Owner' } as any);
    expect(await rowsWhere({ client_id: clientId })).toHaveLength(3);

    await updateContactsForClient(clientId, { client_id: await insertClient('Bulk home') } as any);
    expect(await rowsWhere({ client_id: clientId })).toMatchObject([{ email: 'outside@example.com' }]);
    expect(await rowsWhere({ contact_name_id: first.id })).toEqual([]);
  });

  it('goes with a deleted billing profile, which then no longer applies', async () => {
    await insertProfile(clientId, 'Main');
    const extra = await insertProfile(clientId, 'Extra');
    await save([{ email: 'extra@example.com' }], { profile: extra });
    const result = await deleteClientBillingProfile({ clientId, billingProfileId: extra } as any);
    expect(result, JSON.stringify(result)).not.toHaveProperty('actionError');
    expect(await table('client_billing_profiles').where({ billing_profile_id: extra }).first()).toBeUndefined();
    expect(await rowsWhere({ billing_profile_id: extra })).toEqual([]);
  });

  it('goes with a deleted client and does not block the delete', async () => {
    await save([{ email: 'gone@example.com' }]);
    const result = await runWithTenant(state.tenant, () => deleteClient(clientId));
    expect(await table('clients').where({ client_id: clientId }).first(), JSON.stringify(result)).toBeUndefined();
    expect(await rowsWhere({ client_id: clientId })).toEqual([]);
  });
});

describe('merging a client into another', () => {
  it('keeps the absorbed client\'s copies on its profiles and leaves the target\'s own list alone', async () => {
    const target = await insertClient('Target');
    await insertProfile(target, 'Target main');
    const inherits = await insertProfile(clientId, 'North');
    const own = await insertProfile(clientId, 'North own');
    const none = await insertProfile(clientId, 'North none');
    const contact = await insertContact(clientId, 'Accountant');
    await save([{ email: 'target@example.com' }], { owner: target });
    await save([{ contact_name_id: contact.id }, { email: 'outside@example.com' }]);
    await save([{ email: 'own@example.com' }], { profile: own });
    await save([], { profile: none, noCopies: true });

    await db.transaction((trx) => executeClientMerge(trx, state.tenant, state.userId, { sourceClientId: clientId, targetClientId: target }));

    expect(await cc({ owner: target })).toEqual(['target@example.com']);
    expect(await cc({ owner: target, profile: inherits })).toEqual([contact.email, 'outside@example.com']);
    expect(await cc({ owner: target, profile: own })).toEqual(['own@example.com']);
    expect(await cc({ owner: target, profile: none })).toEqual([]);
    expect(await rowsWhere({ client_id: clientId })).toEqual([]);
  }, HOOK_TIMEOUT);
});
