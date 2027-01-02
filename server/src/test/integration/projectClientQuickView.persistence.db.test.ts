import { insertTestAssets } from '../../../../shared/test-utils/assetFixtures';
import { createAuthorizationBundle, createBundleAssignment, publishBundleRevision, upsertBundleRule } from '@alga-psa/authorization/bundles/service';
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
import { getProjectContactOptions, getProject, getProjects, getProjectDetails, getProjectMetadata, loadProjectListItemsByIds, getProjectClientLocationEquipment, getProjectClientQuickView, getProjectClientQuickViewContacts, getProjectClientQuickViewTags, updateProjectClientQuickView } from '@alga-psa/projects/actions/projectActions';

const state = vi.hoisted(() => ({
  tenant: '',
  user: { user_id: '', user_type: 'internal', roles: [], tenant: '' },
  hideBilling: false,
  contactRead: true,
  projectFields: [] as string[],
  assetFields: [] as string[],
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
vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: async (_user: unknown, resource: string, action: string) =>
    resource === 'contact' && action === 'read' ? state.contactRead : true,
}));
vi.mock('@alga-psa/user-composition/actions/userQueryActions', () => ({
  getAllUsersBasic: async () => [],
  findUserById: async () => null,
}));
vi.mock('@alga-psa/authorization/projectReadAuthorization', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/authorization/projectReadAuthorization')>();
  return {
    ...actual,
    createProjectActionDecider: async (...args: Parameters<typeof actual.createProjectActionDecider>) => {
      const decide = await actual.createProjectActionDecider(...args);
      return async (project: Parameters<typeof decide>[0]) => {
        const decision = await decide(project);
        return { ...decision, redactedFields: [...decision.redactedFields, ...state.projectFields] };
      };
    },
  };
});
vi.mock('@alga-psa/authorization/assetReadAuthorization', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/authorization/assetReadAuthorization')>();
  return {
    ...actual,
    authorizeReadableAssets: async (...args: Parameters<typeof actual.authorizeReadableAssets>) =>
      (await actual.authorizeReadableAssets(...args)).map(({ asset, redactedFields }) => ({
        asset, redactedFields: [...redactedFields, ...state.assetFields],
      })),
  };
});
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
    for (const [resource, action] of [['client', 'read'], ['client', 'update'], ['billing', 'update'], ['project', 'read'], ['tag', 'read'], ['tag', 'create']]) {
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
  state.contactRead = true;
  state.projectFields = [];
  state.assetFields = [];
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
    const phases = await trx('project_phases').where({ tenant, project_id: projectId }).pluck('phase_id');
    const tasks = await trx('project_tasks').where({ tenant }).whereIn('phase_id', phases).pluck('task_id');
    await trx('task_resources').where({ tenant }).whereIn('task_id', tasks).delete();
    await trx('task_checklist_items').where({ tenant }).whereIn('task_id', tasks).delete();
    await trx('project_tasks').where({ tenant }).whereIn('task_id', tasks).delete();
    await trx('project_phases').where({ tenant }).whereIn('phase_id', phases).delete();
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

it.each(['no permission', 'hidden name', 'unrestricted'] as const)(
  'projects the assigned contact on every project response for %s', async (access) => {
    await otherDb('projects').where({ tenant: state.tenant, project_id: projectId })
      .update({ contact_name_id: newContact });
    await otherDb('contacts').where({ tenant: state.tenant, contact_name_id: newContact })
      .update({ is_inactive: true });
    state.contactRead = access !== 'no permission';
    state.hiddenContactFields = access === 'hidden name' ? ['contacts.full_name'] : [];

    const initial = await getProjects();
    const refreshed = await loadProjectListItemsByIds([projectId]);
    const single = await getProject(projectId);
    const metadata = await getProjectMetadata(projectId);
    const detail = await getProjectDetails(projectId);
    expect(Array.isArray(initial)).toBe(true);
    for (const row of [
      Array.isArray(initial) && initial.find((project) => project.project_id === projectId),
      'projects' in refreshed && refreshed.projects[0],
      single, 'project' in metadata && metadata.project, 'project' in detail && detail.project,
    ]) {
      expect.soft(row).toMatchObject({ project_id: projectId });
      if (access === 'unrestricted') {
        expect.soft(row).toMatchObject({ contact_name_id: newContact, contact_name: 'Billing contact 1' });
      } else {
        expect.soft(row).not.toHaveProperty('contact_name_id');
        expect.soft(row).not.toHaveProperty('contact_name');
      }
    }
    if (access === 'unrestricted') {
      expect(await getProjectContactOptions(clientId)).toEqual([
        { contact_name_id: previousContact, full_name: 'Billing contact 0' },
      ]);
    } else {
      for (const response of [metadata, detail]) {
        expect.soft(JSON.stringify(response)).not.toContain(newContact);
        expect.soft(JSON.stringify(response)).not.toContain('Billing contact 1');
      }
    }
  },
);

it.each(['unrestricted', 'no permission', 'outside scope', 'within scope'] as const)(
  'applies the initial tag read policy to refreshed rows for %s', async (access) => {
    const { tenant, user: { user_id: actorUserId } } = state;
    const definitionId = randomUUID();
    const mappingId = randomUUID();
    const tagText = 'Project scoped label';
    await otherDb.transaction(async (trx) => {
      await trx('tag_definitions').insert({ tenant, tag_id: definitionId, tagged_type: 'project', tag_text: tagText });
      await trx('tag_mappings').insert({ tenant, mapping_id: mappingId, tag_id: definitionId, tagged_id: projectId, tagged_type: 'project' });
    });
    const originalUser = state.user;
    try {
      if (access !== 'unrestricted') {
        const userId = randomUUID();
        await otherDb('users').insert({ tenant, user_id: userId, user_type: 'internal', username: userId, email: `${userId}@example.invalid`, hashed_password: 'unused' });
        state.user = { ...state.user, user_id: userId };
        if (access === 'outside scope' || access === 'within scope') {
          await otherDb.transaction(async (trx) => {
            const { role_id } = await trx('user_roles').where({ tenant, user_id: actorUserId }).first('role_id');
            await trx('user_roles').insert({ tenant, role_id, user_id: userId });
            const allowedClient = await trx('clients').where({ tenant }).whereNot('client_id', clientId).first('client_id');
            const bundle = await createAuthorizationBundle(trx, { tenant, name: userId, actorUserId });
            const revision = { tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId };
            await upsertBundleRule(trx, { ...revision, resourceType: 'tag', action: 'read',
              templateKey: 'selected_clients', config: { selectedClientIds: [access === 'within scope' ? clientId : allowedClient.client_id] },
            });
            await publishBundleRevision(trx, revision);
            await createBundleAssignment(trx, { tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: userId, actorUserId });
          });
        }
      }
      const initial = await findTagsByEntityIds([projectId], 'project');
      const refreshed = await loadProjectListItemsByIds([projectId]);
      expect(refreshed).toMatchObject({ projects: [expect.objectContaining({ project_id: projectId })] });
      const tags = 'metadata' in refreshed ? refreshed.metadata.projectTags[projectId] ?? [] : [];
      expect(tags).toEqual(Array.isArray(initial) ? initial : []);
      if (access === 'unrestricted' || access === 'within scope') expect(tags).toContainEqual(expect.objectContaining({
        tag_id: mappingId, definition_tag_id: definitionId, tag_text: tagText,
      }));
      else {
        expect(JSON.stringify(refreshed)).not.toContain(mappingId);
        expect(JSON.stringify(refreshed)).not.toContain(tagText);
      }
    } finally {
      state.user = originalUser;
      await otherDb('tag_mappings').where({ tenant, mapping_id: mappingId }).delete();
      await otherDb('tag_definitions').where({ tenant, tag_id: definitionId }).delete();
    }
  },
);

it.each([
  { fields: ['project_tasks.checklist_items'], checklist: false, resources: true, columns: true },
  { fields: ['project_tasks.resources'], checklist: true, resources: false, columns: true },
  { fields: ['task_checklist_items.item_name', 'task_resources.role'], checklist: true, resources: true, columns: false },
  { fields: [], checklist: true, resources: true, columns: true },
])('honors task and child fields in project detail ($fields)', async ({ fields, checklist, resources, columns }) => {
  const { tenant, user: { user_id: userId } } = state;
  const phaseId = randomUUID();
  const taskId = randomUUID();
  const resourceId = randomUUID();
  await otherDb.transaction(async (trx) => {
    await trx('project_phases').insert({ tenant, phase_id: phaseId, project_id: projectId, phase_name: 'Phase',
      status: 'open', order_number: 1, wbs_code: 'phase-1' });
    await trx('project_tasks').insert({ tenant, task_id: taskId, phase_id: phaseId, task_name: 'Task', wbs_code: 'task-1' });
    await trx('task_checklist_items').insert({ tenant, checklist_item_id: randomUUID(), task_id: taskId, item_name: 'Checklist text', completed: false, order_number: 1 });
    await trx('users').insert({ tenant, user_id: resourceId, user_type: 'internal', username: resourceId, email: `${resourceId}@example.invalid`, hashed_password: 'unused' });
    await trx('task_resources').insert({ tenant, assignment_id: randomUUID(), task_id: taskId, assigned_to: userId, additional_user_id: resourceId, role: 'Resource role' });
  });
  state.projectFields = fields;
  const detail = await getProjectDetails(projectId);
  expect(detail).toMatchObject({ tasks: [expect.objectContaining({ task_id: taskId })] });
  const task = 'tasks' in detail ? detail.tasks[0] : undefined;
  if (checklist) {
    expect(task?.checklist_items).toHaveLength(1);
    expect(task?.checklist_items?.[0].item_name).toBe(columns ? 'Checklist text' : undefined);
  } else expect(task).not.toHaveProperty('checklist_items');
  if (resources) {
    expect(task?.resources).toHaveLength(1);
    expect(task?.resources?.[0].role).toBe(columns ? 'Resource role' : undefined);
  } else expect(task).not.toHaveProperty('resources');
});

it.each([false, true])('projects real location checkout rows with restrictions %s', async (restricted) => {
  const { tenant } = state;
  const locationId = randomUUID();
  const assetIds = [randomUUID(), randomUUID()];
  const checkedOutAt = '2025-10-01T14:00:00.000Z';
  const due = '2025-10-10T14:00:00.000Z';
  await otherDb.transaction(async (trx) => {
    await trx('client_locations').insert({ tenant, client_id: clientId, location_id: locationId, location_name: 'Test site', address_line1: '1 Test Way', city: 'Test City', country_code: 'US', country_name: 'United States', is_active: true });
    await insertTestAssets(trx, assetIds.map((asset_id, index) => ({
      tenant, asset_id, client_id: clientId, asset_type: 'workstation', asset_tag: asset_id, name: `Asset ${index}`, status: 'active',
    })));
    await trx('checkouts').insert(assetIds.map((id, index) => ({
      tenant, checkout_id: randomUUID(), item_kind: 'asset', item_id: id, quantity: 1,
      holder_kind: index === 0 ? 'location' : 'asset', holder_id: index === 0 ? locationId : assetIds[0],
      client_id: clientId, source: 'manual', state: 'open', checked_out_at: checkedOutAt,
      expected_checkin_at: due, acceptance_state: 'accepted', checkout_note: `Checkout note ${index}`,
    })));
  });
  try {
    state.assetFields = restricted ? ['checkouts.checked_out_at', 'expected_checkin_at', 'acceptance_state', 'checkouts.checkout_note'] : [];
    const result = await getProjectClientLocationEquipment(clientId, locationId, projectId);
    expect(result).toMatchObject({ holder: { holder_name: 'Test site' }, assets: expect.any(Array) });
    const assets = 'assets' in result ? result.assets : [];
    expect(assets).toHaveLength(2);
    for (const [index, id] of assetIds.entries()) {
      expect(assets.find((asset) => asset.asset_id === id)).toMatchObject({
        held_via_asset_id: index === 0 ? null : assetIds[0],
        checked_out_at: restricted ? null : checkedOutAt,
        expected_checkin_at: restricted ? null : due,
        acceptance_state: restricted ? null : 'accepted',
        checkout_note: restricted ? null : `Checkout note ${index}`,
        ...(restricted ? { is_overdue: false } : {}),
      });
    }
  } finally {
    await otherDb('checkouts').where({ tenant }).whereIn('item_id', assetIds).delete();
    await otherDb('assets').where({ tenant }).whereIn('asset_id', assetIds).delete();
    await otherDb('client_locations').where({ tenant, location_id: locationId }).delete();
  }
});
