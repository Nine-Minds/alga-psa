import { NextRequest } from 'next/server';
import { GET } from '../../app/api/clients/quick-view/contacts/route';
import { runWithTenant } from '@alga-psa/db';
import { createTag, findTagsByEntityId, findTagsByEntityIds, getAllTags } from '@alga-psa/tags/actions/tagActions';
import { randomUUID } from 'node:crypto';
import knex, { type Knex } from 'knex';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import {
  createInventoryTestTenant,
  getInventoryTestDatabaseConnection,
} from '../../../../packages/inventory/src/test-utils/inventoryTestDatabase';
import { getProjectClientQuickView, getProjectClientQuickViewContacts, getProjectClientQuickViewTags, updateProjectClientQuickView } from '@alga-psa/projects/actions/projectActions';

const state = vi.hoisted(() => ({
  tenant: '',
  user: { user_id: '', user_type: 'internal', roles: [], tenant: '' },
  hideBilling: false,
  hiddenTagFields: [] as string[],
  hiddenContactFields: [] as string[],
  afterNextTransaction: undefined as (() => Promise<void>) | undefined,
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: async () => ({ knex: actionDb, tenant: state.tenant }),
    withTransaction: async (db: Knex, run: (trx: Knex.Transaction) => Promise<unknown>) => {
      const afterCommit = state.afterNextTransaction;
      state.afterNextTransaction = undefined;
      const result = await actual.withTransaction(db, run);
      await afterCommit?.();
      return result;
    },
  };
});
vi.mock('@alga-psa/auth', () => {
  const wrap = (run: Function) => (...args: unknown[]) =>
    runWithTenant(state.tenant, () => run(state.user, { tenant: state.tenant }, ...args));
  return { AuthenticationError: class AuthenticationError extends Error {}, withAuth: wrap, withOptionalAuth: wrap, hasPermission: async () => true };
});
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/authorization/clientReadAuthorization', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/authorization/clientReadAuthorization')>();
  return {
    ...actual,
    createContactReadDecider: async (...args: Parameters<typeof actual.createContactReadDecider>) => {
      const decide = await actual.createContactReadDecider(...args);
      return async (contact: Parameters<typeof decide>[0]) => {
        const decision = await decide(contact);
        return { ...decision, redactedFields: [...decision.redactedFields, ...state.hiddenContactFields] };
      };
    },
    createClientAccessDecider: async (...args: Parameters<typeof actual.createClientAccessDecider>) => {
      const decide = await actual.createClientAccessDecider(...args);
      return async (client: Parameters<typeof decide>[0]) => {
        const decision = await decide(client);
        return { ...decision, redactedFields: [
          ...decision.redactedFields, ...state.hiddenTagFields,
          ...(state.hideBilling ? ['billing_contact_id', 'billing_email'] : []),
        ] };
      };
    },
  };
});
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn(), publishWorkflowEvent: vi.fn() }));
vi.mock('@alga-psa/storage', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/storage')>(),
  getEntityImageUrl: async () => null,
}));

let actionDb: Knex;
let otherDb: Knex;
let clientId: string;
let projectId: string;
let previousContact: string;
let newContact: string;

const previousEmail = 'old-billing@example.invalid';
const newEmail = 'new-billing@example.invalid';

beforeAll(async () => {
  const connection = getInventoryTestDatabaseConnection();
  actionDb = knex({ client: 'pg', connection, pool: { min: 0, max: 1 } });
  otherDb = knex({ client: 'pg', connection, pool: { min: 0, max: 1 } });
  state.tenant = await createInventoryTestTenant(actionDb);
  state.user.tenant = state.tenant;
  state.user.user_id = (await actionDb('users').where({ tenant: state.tenant }).first('user_id')).user_id;
  const tenant = state.tenant;
  const roleId = randomUUID();
  await actionDb.transaction(async (trx) => {
    await trx('roles').insert({ tenant, role_id: roleId, role_name: 'Tag reader', msp: true, client: false });
    await trx('user_roles').insert({ tenant, user_id: state.user.user_id, role_id: roleId });
    for (const [resource, action] of [['client', 'read'], ['client', 'update'], ['tag', 'read'], ['tag', 'create']]) {
      const permissionId = randomUUID();
      await trx('permissions').insert({
        tenant, permission_id: permissionId, resource, action, msp: true, client: false,
      });
      await trx('role_permissions').insert({ tenant, role_id: roleId, permission_id: permissionId });
    }
  });
  const [action, other] = await Promise.all([
    actionDb.raw('select pg_backend_pid() as pid'),
    otherDb.raw('select pg_backend_pid() as pid'),
  ]);
  expect(action.rows[0].pid).not.toBe(other.rows[0].pid);
});

beforeEach(async () => {
  state.hideBilling = false;
  state.hiddenTagFields = [];
  state.hiddenContactFields = [];
  clientId = randomUUID();
  projectId = randomUUID();
  previousContact = randomUUID();
  newContact = randomUUID();
  const tenant = state.tenant;
  await otherDb.transaction(async (trx) => {
    await trx('clients').insert({ tenant, client_id: clientId, client_name: 'Original name', billing_cycle: 'monthly' });
    await trx('contacts').insert([previousContact, newContact].map((contact_name_id, index) => ({
      tenant, client_id: clientId, contact_name_id, full_name: `Billing contact ${index}`,
      email: `billing-contact-${index}@example.invalid`,
    })));
    await trx('clients').where({ tenant, client_id: clientId }).update({
      billing_contact_id: previousContact, billing_email: previousEmail,
    });
    const { status_id: status } = await trx('statuses').where({ tenant }).first('status_id');
    await trx('projects').insert({
      tenant, project_id: projectId, client_id: clientId, status, project_name: 'Quick View project',
      wbs_code: 'QUICKVIEW', project_number: 'QUICKVIEW',
    });
  });
});

afterEach(async () => {
  state.afterNextTransaction = undefined;
  const tenant = state.tenant;
  await otherDb.transaction(async (trx) => {
    await trx('projects').where({ tenant, project_id: projectId }).delete();
    await trx('clients').where({ tenant, client_id: clientId }).update({ billing_contact_id: null });
    await trx('contacts').where({ tenant, client_id: clientId }).delete();
    await trx('clients').where({ tenant, client_id: clientId }).delete();
  });
});
afterAll(async () => { await Promise.all([actionDb?.destroy(), otherDb?.destroy()]); });

const readClient = () => otherDb('clients').where({ tenant: state.tenant, client_id: clientId })
  .first('client_name', 'billing_contact_id', 'billing_email');

it.each([false, true])('preserves a concurrent billing change on a name-only save with billing hidden %s', async (hidden) => {
  state.hideBilling = hidden;
  // Pause the real save after its authorization/read transaction commits. The
  // independent writer must commit before the action can reach its updater.
  const changeBilling = vi.fn(async () => {
    const updated = await otherDb('clients').where({ tenant: state.tenant, client_id: clientId })
      .update({ billing_contact_id: newContact, billing_email: newEmail });
    expect(updated).toBe(1);
  });
  state.afterNextTransaction = changeBilling;

  const result = await updateProjectClientQuickView(clientId, { client_name: 'Renamed client' }, projectId);
  expect(changeBilling).toHaveBeenCalledOnce();
  expect(await readClient()).toEqual({
    client_name: 'Renamed client', billing_contact_id: newContact, billing_email: newEmail,
  });
  expect(result).toMatchObject({
    client_id: clientId,
    client_name: 'Renamed client',
    billing_contact_id: hidden ? null : newContact,
    billing_email: hidden ? null : newEmail,
  });
});

it('persists an authorized explicit billing change through Quick View', async () => {
  const billing = { billing_contact_id: newContact, billing_email: newEmail };
  const result = await updateProjectClientQuickView(clientId, billing, projectId);
  expect(result).toMatchObject({ client_id: clientId, ...billing });
  expect(await readClient()).toEqual({ client_name: 'Original name', ...billing });
});

it.each([
  { fields: ['contact.client_id'] },
  { fields: ['fields.contacts.is_inactive'] },
  { fields: ['contact.client_id', 'fields.contacts.is_inactive'] },
])('keeps internal contact fields out of the action and HTTP responses ($fields)', async ({ fields }) => {
  state.hiddenContactFields = fields;
  const actionBody = JSON.stringify(await getProjectClientQuickViewContacts(clientId, projectId));
  const response = await GET(new NextRequest(
    `http://localhost/api/clients/quick-view/contacts?roster=default&clientId=${clientId}&sourceProjectId=${projectId}`,
  ));
  expect(response.status).toBe(200);
  const httpBody = await response.text();

  for (const body of [actionBody, httpBody]) {
    expect.soft(JSON.parse(body)).toContainEqual({
      contact_name_id: newContact, full_name: 'Billing contact 1', email: 'billing-contact-1@example.invalid',
    });
    expect.soft(body).not.toContain('client_id');
    expect.soft(body).not.toContain(clientId);
    expect.soft(body).not.toContain('is_inactive');
    expect.soft(body).not.toContain('false');
  }
});

it('saves a permitted default contact and hydrates its selection through the HTTP roster', async () => {
  const initial = await getProjectClientQuickViewContacts(clientId, projectId);
  expect(initial.some((contact) => contact.contact_name_id === newContact)).toBe(true);
  const result = await updateProjectClientQuickView(clientId, { properties: { primary_contact_id: newContact } }, projectId);
  expect(result).toMatchObject({ client_id: clientId });
  const stored = await otherDb('clients').where({ tenant: state.tenant, client_id: clientId }).first('properties');
  expect(stored?.properties).toMatchObject({ primary_contact_id: newContact });
  const hydrated = await getProjectClientQuickView(clientId, projectId);
  expect(JSON.stringify(hydrated)).not.toContain(newContact);
  const response = await GET(new NextRequest(
    `http://localhost/api/clients/quick-view/contacts?roster=default&clientId=${clientId}&sourceProjectId=${projectId}`,
  ));
  expect(response.status).toBe(200);
  expect(await response.json()).toContainEqual(expect.objectContaining({ contact_name_id: newContact, isDefault: true }));
});

it.each([
  { fields: ['fields.clients.tags'], visible: false },
  { fields: ['displayTags'], visible: false },
  { fields: [], visible: true },
])('enforces client tag visibility in hydration and entity tag reads ($fields)', async ({ fields, visible }) => {
  const tenant = state.tenant;
  const tagId = randomUUID();
  const tagText = `Tag ${tagId}`;
  const tagWriteText = `Edit ${tagId}`;
  await otherDb('tag_definitions').insert({ tenant, tag_id: tagId, tag_text: tagText, tagged_type: 'client' });
  try {
    await otherDb('tag_mappings').insert({ tenant, tag_id: tagId, tagged_id: clientId, tagged_type: 'client' });
    state.hiddenTagFields = fields;

    const hydration = await getProjectClientQuickView(clientId, projectId);
    expect(hydration?.quickViewAccess?.redactedFields).toEqual(fields);
    expect(JSON.stringify(hydration)).not.toContain(tagText);
    const responses = await Promise.all([
      getProjectClientQuickViewTags(clientId),
      getProjectClientQuickViewTags(clientId, projectId),
      findTagsByEntityId(clientId, 'client'),
      findTagsByEntityIds([clientId], 'client'),
      getAllTags(),
    ]);
    for (const tags of responses) {
      if (visible) {
        expect(tags).toEqual([expect.objectContaining({ tag_text: tagText })]);
      } else {
        expect(tags).toEqual([]);
        expect(JSON.stringify(tags)).not.toContain(tagText);
      }
    }
    await expect(getProjectClientQuickViewTags(clientId, randomUUID())).rejects.toThrow('Cannot read project client');
    const tagWrite = await createTag({ tagged_type: 'client', tagged_id: clientId, tag_text: tagWriteText });
    if (visible) {
      expect(tagWrite).toMatchObject({ tag_text: tagWriteText });
    } else {
      expect(tagWrite).toHaveProperty('permissionError', 'Permission denied: Cannot update client tags');
      expect(JSON.stringify(tagWrite)).not.toContain(tagText);
    }
    const updated = await updateProjectClientQuickView(clientId, { client_name: 'Updated client' }, projectId);
    expect(updated).toMatchObject({ client_name: 'Updated client' });
    expect(JSON.stringify(updated)).not.toContain(tagText);
  } finally {
    await otherDb('tag_definitions').where({ tenant, tagged_type: 'client' })
      .whereIn('tag_text', [tagText, tagWriteText]).delete();
  }
});
