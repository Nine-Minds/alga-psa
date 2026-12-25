// @vitest-environment jsdom
import React from 'react';
import { randomUUID } from 'node:crypto';
import knexLib, { type Knex } from 'knex';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createInventoryTestTenant, getInventoryTestDatabaseConnection } from '../../../inventory/src/test-utils/inventoryTestDatabase';
import { getProject } from '../actions/projectActions';
import ProjectModel from '../models/project';
import ProjectDetailsEdit from './ProjectDetailsEdit';

const state = vi.hoisted(() => ({
  db: null as Knex.Transaction | null,
  tenant: '',
  user: { user_id: '', user_type: 'internal', roles: [], tenant: '' },
  canReadClients: true,
  hideProjectContact: false,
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
      || (resource === 'contact' && action === 'read'),
}));
vi.mock('@alga-psa/authorization/projectReadAuthorization', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/authorization/projectReadAuthorization')>();
  return {
    ...actual,
    createProjectActionDecider: async (...args: Parameters<typeof actual.createProjectActionDecider>) => {
      const decide = await actual.createProjectActionDecider(...args);
      return async (project: Parameters<typeof decide>[0]) => {
        const decision = await decide(project);
        return state.hideProjectContact
          ? { ...decision, redactedFields: [...decision.redactedFields, 'contact_name_id', 'contact_name'] }
          : decision;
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
vi.mock('@alga-psa/user-composition/actions', () => ({ getAllUsersBasic: async () => [], getUserAvatarUrlsBatchAction: vi.fn() }));
vi.mock('../context/ClientIntegrationContext', () => ({
  useClientIntegration: () => ({ getContactsByClient: async () => [], getAllContacts: async () => [] }),
}));
vi.mock('./settings/projects/ProjectTaskStatusSettings', () => ({ ProjectTaskStatusSettings: () => null }));
vi.mock('./ClientPortalConfigEditor', () => ({ default: () => null }));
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
  state.hideProjectContact = false;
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
  await fixture?.rollback();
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
  fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Save and Close' }));
    await waitFor(() => expect(state.update).toHaveBeenCalledExactlyOnceWith(projectId, { client_id: destinationId }));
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

async function assignSourceContact() {
  const contactId = randomUUID();
  await fixture('contacts').insert({
    tenant: state.tenant, contact_name_id: contactId, client_id: sourceId,
    full_name: 'Source-only contact', email: 'source-contact@example.invalid',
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
  fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Save and Close' }));
    await waitFor(() => expect(state.update).toHaveBeenCalledExactlyOnceWith(projectId, {
      client_id: destinationId,
      ...(hidden ? {} : { contact_name_id: null }),
    }));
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
