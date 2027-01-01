// @vitest-environment jsdom
import React from 'react';
import { randomUUID } from 'node:crypto';
import knexLib, { type Knex } from 'knex';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createInventoryTestTenant, getInventoryTestDatabaseConnection } from '../../../inventory/src/test-utils/inventoryTestDatabase';
import { getProject, getProjectEditAccess, getProjectMetadata } from '../actions/projectActions';
import ProjectModel from '../models/project';
import ProjectDetailsEdit from './ProjectDetailsEdit';

const state = vi.hoisted(() => ({
  db: null as Knex | null,
  tenant: '',
  user: { user_id: '', user_type: 'internal', roles: [], tenant: '' },
  canReadClients: true,
  canReadContacts: true,
  deniedContactId: undefined as string | undefined,
  hideProjectContact: false,
  restrictDescription: false,
  update: vi.fn(),
  error: vi.fn(),
}));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => ({ knex: state.db, tenant: state.tenant }),
  withTransaction: (_db: unknown, run: (trx: Knex.Transaction) => Promise<unknown>) => state.db!.transaction(run),
}));
vi.mock('@alga-psa/auth', () => {
  const withAuth = (run: Function) => (...args: unknown[]) => run(state.user, { tenant: state.tenant }, ...args);
  return { withAuth, withOptionalAuth: withAuth };
});
vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: async (_user: unknown, resource: string, action: string) =>
    (resource === 'project' && ['read', 'update'].includes(action))
      || (resource === 'client' && action === 'read' && state.canReadClients)
      || (resource === 'contact' && action === 'read' && state.canReadContacts),
}));
vi.mock('@alga-psa/authorization/clientReadAuthorization', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/authorization/clientReadAuthorization')>();
  return {
    ...actual,
    createContactReadDecider: async (...args: Parameters<typeof actual.createContactReadDecider>) => {
      const decide = await actual.createContactReadDecider(...args);
      return async (contact: Parameters<typeof decide>[0]) => {
        const decision = await decide(contact);
        return { ...decision, allowed: decision.allowed && contact.contact_name_id !== state.deniedContactId };
      };
    },
  };
});
vi.mock('@alga-psa/authorization/projectReadAuthorization', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/authorization/projectReadAuthorization')>();
  return {
    ...actual,
    createProjectActionDecider: async (...args: Parameters<typeof actual.createProjectActionDecider>) => {
      const decide = await actual.createProjectActionDecider(...args);
      return async (project: Parameters<typeof decide>[0]) => {
        const decision = await decide(project);
        return {
          ...decision,
          redactedFields: [
            ...decision.redactedFields,
            ...(state.hideProjectContact ? ['contact_name_id', 'contact_name'] : []),
            ...(state.restrictDescription ? ['description'] : []),
          ],
        };
      };
    },
  };
});
vi.mock('../actions/projectActions', async (importOriginal) => {
  const actions = await importOriginal<typeof import('../actions/projectActions')>();
  state.update.mockImplementation(actions.updateProject);
  return { ...actions, updateProject: state.update, getProjectStatuses: async () => [] };
});
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn(), publishWorkflowEvent: vi.fn() }));
vi.mock('@alga-psa/formatting/avatarUtils', () => ({ getClientLogoUrlsBatch: async () => new Map() }));
vi.mock('@alga-psa/tags/lib/displayTags', () => ({ attachDisplayTags: async (_db: unknown, _tenant: string, _user: unknown, _type: string, rows: unknown[]) => rows }));
vi.mock('../actions/stagingActions', () => ({ releaseAllProjectStaging: vi.fn() }));
vi.mock('../lib/serviceOptions', () => ({ loadServiceOptions: async () => [] }));
vi.mock('@alga-psa/tags/actions', () => ({ findTagsByEntityId: async () => [], isTagActionError: () => false }));
vi.mock('@alga-psa/tags/hooks', () => ({ useTagPermissions: () => undefined }));
vi.mock('@alga-psa/tags/components', () => ({ TagManager: () => null }));
vi.mock('@alga-psa/user-composition/actions/userQueryActions', () => ({ getAllUsersBasic: async () => [], findUserById: async () => null }));
vi.mock('@alga-psa/user-composition/actions', () => ({ getAllUsersBasic: async () => [], getUserAvatarUrlsBatchAction: vi.fn() }));
vi.mock('./ClientPortalConfigEditor', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/QuickAddStatus', () => ({ QuickAddStatus: () => null }));
vi.mock('@alga-psa/ui/components/Switch', () => ({ Switch: () => null }));
vi.mock('@alga-psa/ui/components/DatePicker', () => ({ DatePicker: () => null }));
vi.mock('@alga-psa/ui/components/UserPicker', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/Drawer', () => ({ DrawerFooter: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, footer }: { isOpen: boolean; footer: React.ReactNode }) => isOpen ? footer : null,
}));
vi.mock('react-hot-toast', () => {
  const toast = { success: vi.fn(), error: state.error, custom: vi.fn() };
  return { default: toast, toast };
});
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, fallback?: string | { defaultValue?: string }) =>
    (typeof fallback === 'string' ? fallback : fallback?.defaultValue) ?? key }),
}));

let db: Knex;
let fixture: Knex.Transaction;
let projectId: string;
let sourceId: string;
let destinationId: string;

beforeAll(async () => {
  db = knexLib({ client: 'pg', connection: getInventoryTestDatabaseConnection() });
  state.tenant = await createInventoryTestTenant(db);
  state.user.tenant = state.tenant;
  state.user.user_id = (await db('users').where({ tenant: state.tenant }).first('user_id')).user_id;
});

beforeEach(async () => {
  state.canReadClients = true;
  state.canReadContacts = true;
  state.deniedContactId = undefined;
  state.hideProjectContact = false;
  state.restrictDescription = false;
  state.update.mockClear();
  state.error.mockClear();
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  Element.prototype.scrollIntoView ??= () => {};

  fixture = await db.transaction();
  // Each action gets a real transaction / savepoint while the fixture is rolled back after the test.
  state.db = fixture;
  const tenant = state.tenant;
  const directory = Array.from({ length: 26 }, (_, index) => ({
    tenant, client_id: randomUUID(), client_name: `Paging Branch ${String(index).padStart(2, '0')}`, billing_cycle: 'monthly',
  }));
  await fixture('clients').insert(directory);
  sourceId = directory[0].client_id;
  destinationId = directory[25].client_id;
  const status = (await fixture('statuses').where({ tenant }).first('status_id')).status_id;
  projectId = randomUUID();
  await fixture('projects').insert({
    tenant, project_id: projectId, project_name: 'Client reassignment',
    client_id: sourceId, status, wbs_code: 'PAGING', project_number: 'PAGING',
  });
});

afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  if (!fixture.isCompleted()) {
    await fixture.rollback();
  } else {
    await db.transaction(async (trx) => {
      const tenant = state.tenant;
      await trx('project_phases').where({ tenant, project_id: projectId }).del();
      await trx('projects').where({ tenant, project_id: projectId }).del();
      await trx('contacts').where({ tenant }).whereIn('client_id', [sourceId, destinationId]).del();
      await trx('clients').where({ tenant }).where('client_name', 'like', 'Paging Branch %').del();
    });
  }
});
afterAll(async () => { await db?.destroy(); });

async function selectDestinationClient() {
  await screen.findByText('Paging Branch 00');
  const picker = document.getElementById('client-picker-trigger') as HTMLButtonElement;
  await waitFor(() => expect(picker.disabled).toBe(false));
  fireEvent.click(picker);
  fireEvent.change(await screen.findByPlaceholderText('Search clients...'), { target: { value: 'Paging Branch' } });
  await screen.findByText('Paging Branch 24');
  expect(screen.queryByText('Paging Branch 25')).toBeNull();
  const list = screen.getByRole('listbox');
  Object.defineProperties(list, {
    scrollHeight: { value: 1000 }, clientHeight: { value: 300 }, scrollTop: { value: 700 },
  });
  fireEvent.scroll(list);
  fireEvent.click(await screen.findByText('Paging Branch 25'));
}

it.each([true, false])('saves and reopens a second-page selection with client read %s at save time', async (authorized) => {
  const initial = await ProjectModel.getById(fixture, state.tenant, projectId);
  expect(initial?.client_id).toBe(sourceId);
  const onSave = vi.fn();
  const editor = render(<ProjectDetailsEdit initialProject={initial!} onSave={onSave} onCancel={vi.fn()} />);

  await selectDestinationClient();

  state.canReadClients = authorized;
  fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /save and close/i }));
    await waitFor(() => expect(state.update).toHaveBeenCalledExactlyOnceWith(projectId, { client_id: destinationId }, undefined));
    await state.update.mock.results[0].value;
  });
  const result = await state.update.mock.results[0].value;
  if (authorized) {
    expect(result).toMatchObject({ client_id: destinationId });
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ client_id: destinationId }));
    expect(state.error).not.toHaveBeenCalled();
  } else {
    expect(result).toMatchObject({ permissionError: expect.stringContaining('Permission denied') });
    expect(state.error).toHaveBeenCalledWith(result.permissionError);
    expect(onSave).not.toHaveBeenCalled();
  }

  const savedId = authorized ? destinationId : sourceId;
  expect((await fixture('projects').where({ tenant: state.tenant, project_id: projectId }).first('client_id')).client_id).toBe(savedId);
  editor.unmount();
  state.canReadClients = true;
  const reopened = await getProject(projectId);
  if (!reopened || !('project_id' in reopened)) throw new Error('Could not reopen saved project');
  render(<ProjectDetailsEdit initialProject={reopened} onSave={vi.fn()} onCancel={vi.fn()} />);
  expect(await screen.findByText(authorized ? 'Paging Branch 25' : 'Paging Branch 00')).toBeTruthy();
});

async function assignSourceContact(isInactive = false) {
  const contactId = randomUUID();
  await fixture('contacts').insert({
    tenant: state.tenant, contact_name_id: contactId, client_id: sourceId,
    is_inactive: isInactive, full_name: 'Source-only contact', email: 'source-contact@example.invalid',
  });
  await fixture('projects').where({ tenant: state.tenant, project_id: projectId }).update({ contact_name_id: contactId });
  return contactId;
}

it.each([true, false])('handles an existing source contact with the project contact hidden %s', async (hidden) => {
  const contactId = await assignSourceContact();
  state.hideProjectContact = hidden;
  const initial = await getProject(projectId);
  if (!initial || !('project_id' in initial)) throw new Error('Could not load project');
  const onSave = vi.fn();
  const editor = render(<ProjectDetailsEdit initialProject={initial} onSave={onSave} onCancel={vi.fn()} />);

  await selectDestinationClient();
  fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /save and close/i }));
    await waitFor(() => expect(state.update).toHaveBeenCalledExactlyOnceWith(projectId, {
      client_id: destinationId,
      ...(hidden ? {} : { contact_name_id: null }),
    }, undefined));
    await state.update.mock.results[0].value;
  });

  expect(await fixture('projects').where({ tenant: state.tenant, project_id: projectId })
    .first('client_id', 'contact_name_id')).toEqual(hidden
      ? { client_id: sourceId, contact_name_id: contactId }
      : { client_id: destinationId, contact_name_id: null });
  if (hidden) {
    expect(onSave).not.toHaveBeenCalled();
    expect(state.error).toHaveBeenCalledWith(expect.stringContaining('project contact'));
    expect(state.error.mock.calls.flat().join(' ')).not.toContain(contactId);
    expect(screen.getByText('Paging Branch 25')).toBeTruthy();
  } else {
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ client_id: destinationId, contact_name_id: null }));
  }

  editor.unmount();
  const reopened = await getProject(projectId);
  if (!reopened || !('project_id' in reopened)) throw new Error('Could not reopen project');
  expect(reopened.contact_name_id ?? null).toBeNull();
  expect(reopened.contact_name ?? null).toBeNull();
  render(<ProjectDetailsEdit initialProject={reopened} onSave={vi.fn()} onCancel={vi.fn()} />);
  expect(await screen.findByText(hidden ? 'Paging Branch 00' : 'Paging Branch 25')).toBeTruthy();
});

it('rejects direct reassignment with the restricted contact omitted from the patch', async () => {
  const contactId = await assignSourceContact();
  state.hideProjectContact = true;
  const result = await state.update(projectId, { client_id: destinationId, description: 'Must roll back' });
  expect(await fixture('projects').where({ tenant: state.tenant, project_id: projectId })
    .first('client_id', 'contact_name_id', 'description')).toEqual({
    client_id: sourceId, contact_name_id: contactId, description: null,
  });
  expect(result).toMatchObject({ actionError: expect.stringContaining('project contact') });
});

it('only accepts a replacement project contact from the destination client', async () => {
  const sourceContact = await assignSourceContact();
  const destinationContact = randomUUID();
  await fixture('contacts').insert({
    tenant: state.tenant, contact_name_id: destinationContact, client_id: destinationId,
    full_name: 'Destination contact', email: 'destination-contact@example.invalid',
  });
  const readRelationship = () => fixture('projects').where({ tenant: state.tenant, project_id: projectId })
    .first('client_id', 'contact_name_id');

  const denied = await state.update(projectId, { client_id: destinationId, contact_name_id: sourceContact });
  expect(denied).toHaveProperty('actionError', expect.stringContaining('project contact'));
  expect(await readRelationship()).toEqual({ client_id: sourceId, contact_name_id: sourceContact });

  const saved = await state.update(projectId, { client_id: destinationId, contact_name_id: destinationContact });
  expect(saved).toMatchObject({ client_id: destinationId, contact_name_id: destinationContact });
  expect(await readRelationship()).toEqual({ client_id: destinationId, contact_name_id: destinationContact });
});

async function commitStatusFixture() {
  const mappingIds = [randomUUID(), randomUUID()];
  await fixture('project_status_mappings').insert(mappingIds.map((id, index) => ({
    tenant: state.tenant,
    project_id: projectId,
    project_status_mapping_id: id,
    custom_name: ['Ready for work', 'Working on it'][index],
    display_order: index + 1,
  })));
  await fixture.commit();
  // The action opens its own transaction. These assertions read committed
  // values through the pool, independently of the action result and UI.
  state.db = db;
  return mappingIds;
}

const readStoredProject = () => db('projects')
  .where({ tenant: state.tenant, project_id: projectId })
  .first('client_id', 'contact_name_id', 'description');

const readStoredOrder = () => db('project_status_mappings')
  .where({ tenant: state.tenant, project_id: projectId })
  .whereNull('phase_id').orderBy('display_order').pluck('project_status_mapping_id');

async function loadDetailProject() {
  const metadata = await getProjectMetadata(projectId);
  if (!('project' in metadata)) throw new Error('Could not load project metadata');
  return metadata.project;
}

async function renderAndReorder(firstMappingId: string) {
  const initial = await loadDetailProject();
  const onSave = vi.fn();
  function Editor() {
    const [open, setOpen] = React.useState(true);
    return open ? <ProjectDetailsEdit initialProject={initial} onSave={(project) => {
      onSave(project);
      setOpen(false);
    }} onCancel={vi.fn()} /> : null;
  }
  render(<Editor />);
  await screen.findByText('Ready for work');
  fireEvent.click(document.getElementById(`project-status-move-down-${firstMappingId}`)!);
  expect(screen.getByText('Working on it').closest('[role=list]')?.firstElementChild?.textContent).toContain('Working on it');
  expect(screen.getByText('Unsaved status column changes')).toBeTruthy();
  return onSave;
}

async function saveEditor() {
  await waitFor(() => expect((screen.getByRole('button', { name: /save changes/i }) as HTMLButtonElement).disabled).toBe(false));
  const callIndex = state.update.mock.calls.length;
  fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /save and close/i }));
    await waitFor(() => expect(state.update).toHaveBeenCalledTimes(callIndex + 1));
    await state.update.mock.results[callIndex].value;
  });
}

it('keeps committed column order and the editor draft on rejected reassignment, then saves the corrected draft', async () => {
  const contactId = await assignSourceContact(true);
  state.hideProjectContact = true;
  const order = await commitStatusFixture();
  const onSave = await renderAndReorder(order[0]);
  await selectDestinationClient();
  fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Pending description' } });
  expect(await readStoredOrder()).toEqual(order);

  await saveEditor();

  expect(state.error).toHaveBeenCalledWith(expect.stringContaining('Ask someone who can edit the project contact'));
  expect(onSave).not.toHaveBeenCalled();
  expect(await readStoredProject()).toEqual({ client_id: sourceId, contact_name_id: contactId, description: null });
  expect(await readStoredOrder()).toEqual(order);
  expect(screen.getByText('Paging Branch 25')).toBeTruthy();
  expect(screen.getByDisplayValue('Pending description')).toBeTruthy();
  expect(screen.getByText('Unsaved status column changes')).toBeTruthy();
  expect(screen.getByText('Working on it').closest('[role=list]')?.firstElementChild?.textContent).toContain('Working on it');

  fireEvent.click(document.getElementById('client-picker-trigger')!);
  fireEvent.click(await screen.findByText('Paging Branch 00'));
  await saveEditor();

  expect(await readStoredOrder()).toEqual([...order].reverse());
  expect(await readStoredProject()).toEqual({
    client_id: sourceId, contact_name_id: contactId, description: 'Pending description',
  });
  expect(onSave).toHaveBeenCalledTimes(1);
  expect(screen.queryByText('Save Changes')).toBeNull();
});

it('saves a status-only reorder with the existing client and contact intact', async () => {
  const contactId = await assignSourceContact();
  const order = await commitStatusFixture();
  const onSave = await renderAndReorder(order[0]);

  await saveEditor();

  expect(await readStoredOrder()).toEqual([...order].reverse());
  expect(await readStoredProject()).toEqual({ client_id: sourceId, contact_name_id: contactId, description: null });
  expect(onSave).toHaveBeenCalledTimes(1);
});

it.each([false, true])('saves a compatible replacement and reordered columns with an inactive source contact %s', async (inactive) => {
  await assignSourceContact(inactive);
  const destinationContact = randomUUID();
  await fixture('contacts').insert({
    tenant: state.tenant, contact_name_id: destinationContact, client_id: destinationId,
    full_name: 'Destination contact', email: 'destination-contact@example.invalid',
  });
  const order = await commitStatusFixture();
  const onSave = await renderAndReorder(order[0]);
  await selectDestinationClient();
  fireEvent.keyDown(screen.getByRole('combobox', { name: /select contact/i }), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('option', { name: 'Destination contact' }));

  await saveEditor();

  expect(await readStoredOrder()).toEqual([...order].reverse());
  expect(await readStoredProject()).toEqual({ client_id: destinationId, contact_name_id: destinationContact, description: null });
  expect(onSave).toHaveBeenCalledTimes(1);
  expect(await loadDetailProject()).toMatchObject({ client_id: destinationId, contact_name_id: destinationContact });
});

it('can clear an inactive assignment and move the project from its detail editor', async () => {
  const inactiveContact = await assignSourceContact(true);
  const initial = await loadDetailProject();
  expect(initial).toMatchObject({ contact_name_id: inactiveContact, contact_name: 'Source-only contact' });
  const onSave = vi.fn();
  const editor = render(<ProjectDetailsEdit initialProject={initial} onSave={onSave} onCancel={vi.fn()} />);

  const picker = await screen.findByRole('combobox', { name: /select contact/i });
  await waitFor(() => expect(picker).toHaveProperty('disabled', false));
  fireEvent.keyDown(picker, { key: 'Enter' });
  const noContact = await screen.findByRole('option', { name: 'No contact' });
  expect(screen.queryByRole('option', { name: 'Source-only contact' })).toBeNull();
  fireEvent.click(noContact);
  await selectDestinationClient();
  await saveEditor();

  expect(state.update).toHaveBeenCalledExactlyOnceWith(projectId, {
    client_id: destinationId, contact_name_id: null,
  }, undefined);
  expect(onSave).toHaveBeenCalledOnce();
  editor.unmount();
  const reopened = await loadDetailProject();
  expect(reopened).toMatchObject({ client_id: destinationId, contact_name_id: null });
  render(<ProjectDetailsEdit initialProject={reopened} onSave={vi.fn()} onCancel={vi.fn()} />);
  expect(await screen.findByText('Paging Branch 25')).toBeTruthy();
});

it.each([
  { denial: 'coarse', change: 'clear' },
  { denial: 'record', change: 'clear' },
  { denial: 'record', change: 'replace' },
  { denial: 'coarse', change: 'replace' },
])('rejects a stale $change after $denial contact access is revoked', async ({ denial, change }) => {
  const sourceContact = await assignSourceContact(true);
  const destinationContact = randomUUID();
  await fixture('contacts').insert({
    tenant: state.tenant, contact_name_id: destinationContact, client_id: destinationId,
    full_name: 'Destination contact', email: 'destination-contact@example.invalid',
  });
  const order = await commitStatusFixture();
  const onSave = await renderAndReorder(order[0]);
  await selectDestinationClient();
  fireEvent.keyDown(screen.getByRole('combobox', { name: /select contact/i }), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('option', { name: change === 'clear' ? 'No contact' : 'Destination contact' }));
  fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Pending reassignment' } });

  if (denial === 'coarse') state.canReadContacts = false;
  else state.deniedContactId = sourceContact;
  await saveEditor();

  expect(state.update.mock.calls[0]?.[1]).toEqual({
    client_id: destinationId, contact_name_id: change === 'clear' ? null : destinationContact,
    description: 'Pending reassignment',
  });
  expect.soft(onSave).not.toHaveBeenCalled();
  expect.soft(await readStoredProject()).toEqual({ client_id: sourceId, contact_name_id: sourceContact, description: null });
  expect.soft(await readStoredOrder()).toEqual(order);
  expect.soft(state.error).toHaveBeenCalledWith(expect.stringContaining('Ask someone who can edit the project contact'));
  expect.soft(screen.queryByDisplayValue('Pending reassignment')).not.toBeNull();
  expect.soft(screen.queryByText('Unsaved status column changes')).not.toBeNull();

  cleanup();
  const metadata = await loadDetailProject();
  expect(JSON.stringify(metadata)).not.toContain(sourceContact);
  expect(await getProjectEditAccess(projectId)).toEqual({ restrictedFields: ['contact_name_id'] });
  render(<ProjectDetailsEdit initialProject={metadata} onSave={vi.fn()} onCancel={vi.fn()} />);
  await waitFor(() => expect(document.getElementById('client-picker-trigger')).toHaveProperty('disabled', false));
  expect(screen.queryByRole('combobox', { name: /select contact/i })).toBeNull();
});

it('rejects a newly restricted project field without committing the reordered columns', async () => {
  const order = await commitStatusFixture();
  const onSave = await renderAndReorder(order[0]);
  await waitFor(() => expect((screen.getByLabelText('Description') as HTMLTextAreaElement).disabled).toBe(false));
  fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Restricted pending description' } });
  state.restrictDescription = true;

  await saveEditor();

  expect(state.error).toHaveBeenCalledWith(expect.stringContaining('permissions restrict these fields'));
  expect(onSave).not.toHaveBeenCalled();
  expect(await readStoredProject()).toEqual({ client_id: sourceId, contact_name_id: null, description: null });
  expect(await readStoredOrder()).toEqual(order);
});

it('rolls back the project and phase scope change if a later reorder refers to a missing column', async () => {
  const phaseId = randomUUID();
  await fixture('project_phases').insert({
    tenant: state.tenant, project_id: projectId, phase_id: phaseId,
    phase_name: 'Phase with staged columns', status: 'active', order_number: 1, wbs_code: 'PAGING.1',
  });
  const order = await commitStatusFixture();
  const readPhaseOrder = () => db('project_status_mappings')
    .where({ tenant: state.tenant, project_id: projectId, phase_id: phaseId })
    .orderBy('display_order').pluck('custom_name');

  const phaseScopes = [{ phaseId, mode: 'custom' as const }];
  const rejected = await state.update(projectId, { description: 'Staged phase settings' }, {
    phaseScopes,
    orders: [{ phaseId: null, mappingIds: [order[1], randomUUID()] }],
  });

  expect(rejected).toHaveProperty('actionError', expect.stringContaining('Please refresh and try again'));
  expect(await readStoredProject()).toHaveProperty('description', null);
  expect(await readStoredOrder()).toEqual(order);
  expect(await readPhaseOrder()).toEqual([]);

  const saved = await state.update(projectId, { description: 'Staged phase settings' }, {
    phaseScopes,
    orders: [{ phaseId: null, mappingIds: [...order].reverse() }],
  });
  expect(saved).toHaveProperty('description', 'Staged phase settings');
  expect(await readStoredProject()).toHaveProperty('description', 'Staged phase settings');
  expect(await readStoredOrder()).toEqual([...order].reverse());
  expect(await readPhaseOrder()).toEqual(['Ready for work', 'Working on it']);

  await state.update(projectId, {}, { phaseScopes: [{ phaseId, mode: 'defaults' }], orders: [] });
  expect(await readPhaseOrder()).toEqual([]);
});
