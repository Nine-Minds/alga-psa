// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { IProject } from '@alga-psa/types';
import type { ClientPickerSearchFn } from '@alga-psa/ui/components/AsyncClientPicker';
import ProjectDetailsEdit from './ProjectDetailsEdit';

const state = vi.hoisted(() => ({
  searchClients: vi.fn<ClientPickerSearchFn>(), update: vi.fn(), editAccess: vi.fn(), contacts: vi.fn(async () => []), success: vi.fn(), error: vi.fn(),
}));
vi.mock('react-hot-toast', () => ({ toast: { success: state.success, error: state.error } }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, fallback?: string | { defaultValue?: string }) =>
    (typeof fallback === 'string' ? fallback : fallback?.defaultValue) ?? key }),
}));
vi.mock('../actions/projectActions', () => ({
  updateProject: state.update,
  searchProjectClientsForPicker: state.searchClients,
  getProjectEditAccess: state.editAccess,
  getProjectStatuses: async () => [{ status_id: 'open', name: 'Open' }, { status_id: 'ready', name: 'Ready' }],
}));
vi.mock('../actions/stagingActions', () => ({ releaseAllProjectStaging: vi.fn() }));
vi.mock('@alga-psa/inventory/lib/stockConflict', () => ({ isStockConflictResult: () => false }));
vi.mock('../lib/serviceOptions', () => ({ loadServiceOptions: async () => [] }));
vi.mock('@alga-psa/core', () => ({ timeEntryServiceChoices: () => [] }));
vi.mock('@alga-psa/tags/actions', () => ({ findTagsByEntityId: async () => [], isTagActionError: () => false }));
vi.mock('@alga-psa/tags/hooks', () => ({ useTagPermissions: () => undefined }));
vi.mock('@alga-psa/tags/components', () => ({ TagManager: () => null }));
vi.mock('@alga-psa/user-composition/actions', () => ({ getAllUsersBasic: async () => [], getUserAvatarUrlsBatchAction: vi.fn() }));
vi.mock('../context/ClientIntegrationContext', () => ({
  useClientIntegration: () => ({ getContactsByClient: state.contacts, getAllContacts: state.contacts }),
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
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ value, onValueChange, options, placeholder }: {
    value: string; onValueChange: (value: string) => void; options: { value: string; label: string }[]; placeholder: string;
  }) => <select aria-label={placeholder} value={value ?? ''} onChange={event => onValueChange(event.target.value)}>
    {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
  </select>,
}));

const clients = [{
  client_id: 'client-1', client_name: 'Independently visible client', logoUrl: '/client-logo',
  client_type: 'company' as const, is_inactive: false,
}];
const hiddenProject = {
  project_id: 'project-1', client_id: null, client_name: null, project_name: 'Project',
  description: null, budgeted_hours: null, service_id: null, status: 'open', is_inactive: false,
} as unknown as IProject;

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it('keeps a masked client out of the editor and submits only the changed status', async () => {
  state.editAccess.mockResolvedValue({ restrictedFields: ['description', 'client_id'] });
  const saved = { ...hiddenProject, status: 'ready' };
  state.update.mockResolvedValue(saved);
  const onSave = vi.fn();
  const props = { onSave, onCancel: vi.fn() };
  const view = render(<ProjectDetailsEdit initialProject={hiddenProject} {...props} />);
  expect(document.getElementById('client-picker-trigger')).toBeNull();
  expect(screen.queryByText(clients[0].client_name)).toBeNull();
  expect(screen.queryByRole('img', { name: 'Client logo' })).toBeNull();
  expect(state.contacts).not.toHaveBeenCalled();
  expect(state.searchClients).not.toHaveBeenCalled();
  await screen.findByRole('option', { name: 'Ready' });
  await waitFor(() => expect((screen.getByLabelText('Description') as HTMLTextAreaElement).disabled).toBe(true));
  fireEvent.change(screen.getByRole('combobox', { name: 'Select status' }), { target: { value: 'ready' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save and close' }));
  await waitFor(() => expect(onSave).toHaveBeenCalledWith(saved));
  expect(state.update).toHaveBeenCalledExactlyOnceWith('project-1', { status: 'ready' }, undefined);
  view.rerender(<ProjectDetailsEdit initialProject={saved} {...props} />);
  expect(screen.queryByText(clients[0].client_name)).toBeNull();
});

it('keeps the authorized client picker and ordinary title editing', async () => {
  state.editAccess.mockResolvedValue({ restrictedFields: [] });
  state.searchClients.mockResolvedValue({ clients, total: 1 });
  const visible = { ...hiddenProject, contact_name_id: null, client_id: clients[0].client_id, client_name: clients[0].client_name };
  state.update.mockResolvedValue({ ...visible, project_name: 'Renamed' });
  render(<ProjectDetailsEdit initialProject={visible} onSave={vi.fn()} onCancel={vi.fn()} />);
  expect(await screen.findByText(clients[0].client_name)).toBeTruthy();
  expect(state.searchClients).toHaveBeenCalledExactlyOnceWith({ ids: [visible.client_id] });
  expect(await screen.findByRole('option', { name: 'Ready' })).toBeTruthy();
  await waitFor(() => expect((screen.getByLabelText('Description') as HTMLTextAreaElement).disabled).toBe(false));
  fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'New description' } });
  fireEvent.change(screen.getByLabelText('Project name *'), { target: { value: 'Renamed' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save and close' }));
  await waitFor(() => expect(state.update).toHaveBeenCalledExactlyOnceWith('project-1', { project_name: 'Renamed', description: 'New description' }, undefined));
});

it('searches and pages through the authorized client picker with a linked client beyond the first page', async () => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  Element.prototype.scrollIntoView ??= () => {};
  const clients = Array.from({ length: 205 }, (_, index) => ({
    client_id: `client-${index}`, client_name: `Branch ${String(index).padStart(3, '0')}`,
    client_type: 'company' as const, is_inactive: false, logoUrl: null,
  }));
  const linked = clients[204];
  state.editAccess.mockResolvedValue({ restrictedFields: [] });
  state.searchClients.mockImplementation(async ({ ids, page = 0, pageSize = 25, search = '' } = {}) => {
    const matches = ids ? clients.filter(({ client_id }) => ids.includes(client_id))
      : clients.filter(({ client_name }) => client_name.includes(search));
    return { clients: matches.slice(page * pageSize, (page + 1) * pageSize), total: matches.length };
  });

  render(<ProjectDetailsEdit
    initialProject={{ ...hiddenProject, contact_name_id: null, client_id: linked.client_id, client_name: linked.client_name }}
    onSave={vi.fn()} onCancel={vi.fn()}
  />);
  await screen.findByText(linked.client_name);
  fireEvent.click(document.getElementById('client-picker-trigger')!);
  fireEvent.change(await screen.findByPlaceholderText('Search clients...'), { target: { value: 'Branch 1' } });
  await screen.findByText('Branch 100');
  expect(state.searchClients).toHaveBeenCalledWith(expect.objectContaining({ search: 'Branch 1', page: 0 }));
  const list = screen.getByRole('listbox');
  Object.defineProperties(list, {
    scrollHeight: { value: 1000 }, clientHeight: { value: 300 }, scrollTop: { value: 700 },
  });
  fireEvent.scroll(list);
  await waitFor(() => expect(state.searchClients).toHaveBeenCalledWith(expect.objectContaining({ search: 'Branch 1', page: 1 })));
  const [secondPage] = state.searchClients.mock.calls.find(([params]) => params?.search === 'Branch 1' && params.page === 1)!;
  const next = clients[100 + secondPage!.pageSize!];
  fireEvent.click(await screen.findByText(next.client_name));
  await waitFor(() => expect(state.contacts).toHaveBeenCalledWith(next.client_id));
});

it('keeps the editor open and reports a stale field restriction after save', async () => {
  state.editAccess.mockResolvedValue({ restrictedFields: [] });
  const message = 'No project changes were saved. Your permissions restrict these fields (description).';
  state.update.mockResolvedValue({ actionError: message });
  const onSave = vi.fn();
  render(<ProjectDetailsEdit initialProject={hiddenProject} onSave={onSave} onCancel={vi.fn()} />);

  const description = screen.getByLabelText('Description') as HTMLTextAreaElement;
  await waitFor(() => expect(description.disabled).toBe(false));
  fireEvent.change(description, { target: { value: 'Stale edit' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save and close' }));

  await waitFor(() => expect(state.error).toHaveBeenCalledWith(message));
  expect(state.update).toHaveBeenCalledExactlyOnceWith('project-1', { description: 'Stale edit' }, undefined);
  expect(state.success).not.toHaveBeenCalled();
  expect(onSave).not.toHaveBeenCalled();
  expect(description.value).toBe('Stale edit');
});
