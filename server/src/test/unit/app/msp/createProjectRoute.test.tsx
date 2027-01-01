// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectPickerClient } from '@alga-psa/projects/actions/projectActions';
import { ClientIntegrationProvider } from '@alga-psa/projects/context/ClientIntegrationContext';
import { DEFAULT_CLIENT_PORTAL_CONFIG } from '@alga-psa/types';
import CreateProjectPage from '../../../../app/msp/create-project/page';
import CreateProjectModalPage from '../../../../app/msp/@modal/(.)create-project/page';

const { searchProjectClientsForPicker, createProject, router, success } = vi.hoisted(() => ({
  searchProjectClientsForPicker: vi.fn<() => Promise<{ clients: ProjectPickerClient[]; total: number }>>(),
  createProject: vi.fn(),
  router: { back: vi.fn(), refresh: vi.fn(), replace: vi.fn() },
  success: vi.fn(),
}));

vi.mock('@alga-psa/projects/actions/projectActions', () => ({
  searchProjectClientsForPicker,
  createProject,
  getProjectStatuses: async () => [{ status_id: 'planned', name: 'Planned' }],
}));

const taskStatuses = [
  { status_id: 'todo', name: 'To Do' },
  { status_id: 'doing', name: 'In Progress' },
  { status_id: 'done', name: 'Done', is_closed: true },
];

vi.mock('@alga-psa/projects/actions/projectTaskStatusActions', () => ({
  getTenantProjectStatuses: async () => taskStatuses,
  createTenantProjectStatus: vi.fn(),
}));
vi.mock('@alga-psa/projects/actions/serviceCatalogActions', () => ({
  getServices: async () => ({ services: [] }),
}));
vi.mock('@alga-psa/user-composition/actions/userQueryActions', () => ({
  getAllUsersBasic: async () => [],
}));
vi.mock('@alga-psa/user-composition/actions/avatarActions', () => ({
  getUserAvatarUrlsBatchAction: vi.fn(),
}));
vi.mock('@alga-psa/reference-data/actions/status-actions/statusActions', () => ({
  createStatus: vi.fn(),
}));
vi.mock('@alga-psa/tags/actions/tagActions', () => ({ createTagsForEntity: vi.fn() }));
vi.mock('@alga-psa/tags/components/QuickAddTagPicker', () => ({ QuickAddTagPicker: () => null }));

vi.mock('next/navigation', () => ({ useRouter: () => router }));
vi.mock('react-hot-toast', () => ({ toast: { success } }));
vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({ getServerTranslation: vi.fn() }));
vi.mock('../../../../app/msp/_components/WorkspaceRouteLayout', () => ({
  default: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('react-i18next', () => ({ useTranslation: useTestTranslation }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: useTestTranslation,
  useOptionalI18n: () => undefined,
}));

function useTestTranslation() {
  return {
    t: (key: string, options?: string | { defaultValue?: string; name?: string }) =>
      typeof options === 'string'
        ? options
        : (options?.defaultValue ?? key).replace('{{name}}', options?.name ?? ''),
  };
}

// These responses model the action boundary. The Projects authorization suite
// separately verifies the real loader's scope, record decisions, and projection.
const scopedClient: ProjectPickerClient = {
  client_id: 'allowed-client',
  client_name: 'Allowed Client',
  client_type: null,
  is_inactive: false,
  logoUrl: null,
};

const clientIntegration = {
  getContactsByClient: async () => [],
  getAllContacts: async () => [],
  getContactByContactNameId: async () => null,
  renderQuickAddContact: () => null,
  renderQuickAddClient: () => null,
  renderClientDetails: () => null,
};

async function mountPage(Page = CreateProjectPage) {
  render(<ClientIntegrationProvider value={clientIntegration}>{await Page()}</ClientIntegrationProvider>);
  await screen.findByText('To Do');
}

function openClientPicker() {
  fireEvent.click(document.getElementById('client-picker-trigger')!);
  return screen.getByRole('listbox');
}

describe('MSP create-project route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    searchProjectClientsForPicker.mockResolvedValue({ clients: [scopedClient], total: 1 });
    createProject.mockResolvedValue({ project_id: 'new-project', project_name: 'Office migration' });
  });

  it('offers only the authorized client projection in the standalone form', async () => {
    await mountPage();

    expect(searchProjectClientsForPicker).not.toHaveBeenCalled();
    const picker = within(openClientPicker());
    const options = await picker.findAllByRole('option');
    expect(searchProjectClientsForPicker).toHaveBeenCalledTimes(1);
    expect(options).toHaveLength(1);
    expect(options[0]).toHaveAccessibleName(/Allowed Client/);
    expect(within(options[0]).queryByRole('img')).not.toBeInTheDocument();
    expect(picker.queryByText('Out-of-Scope Client')).not.toBeInTheDocument();
    expect(picker.queryByText('Private billing notes')).not.toBeInTheDocument();
  });

  it('renders an empty picker on client-read denial and keeps required-client validation', async () => {
    searchProjectClientsForPicker.mockResolvedValue({ clients: [], total: 0 });
    await mountPage();

    const picker = within(openClientPicker());
    expect(await screen.findByText('No clients found.')).toBeInTheDocument();
    expect(picker.queryAllByRole('option')).toHaveLength(0);
    fireEvent.click(document.getElementById('client-picker-trigger')!);
    fireEvent.click(screen.getByRole('button', { name: 'Create project' }));

    expect(screen.getByText('Client is required')).toBeInTheDocument();
    expect(createProject).not.toHaveBeenCalled();
    expect(router.refresh).not.toHaveBeenCalled();
    expect(router.replace).not.toHaveBeenCalled();
  });

  it('creates a project for the selected client and returns to Projects', async () => {
    await mountPage();
    fireEvent.click(await within(openClientPicker()).findByRole('option', { name: /Allowed Client/ }));
    fireEvent.change(screen.getByPlaceholderText('Project name *'), { target: { value: 'Office migration' } });
    fireEvent.change(screen.getByPlaceholderText('Description'), { target: { value: 'Move the branch office' } });
    fireEvent.keyDown(screen.getByRole('combobox', { name: /select status/i }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('option', { name: 'Planned' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create project' }));

    await waitFor(() => expect(router.replace).toHaveBeenCalledExactlyOnceWith('/msp/projects'));
    expect(createProject).toHaveBeenCalledExactlyOnceWith({
      project_name: 'Office migration',
      description: 'Move the branch office',
      client_id: 'allowed-client',
      start_date: null,
      end_date: null,
      is_inactive: false,
      status: 'planned',
      assigned_to: null,
      contact_name_id: null,
      budgeted_hours: null,
      client_portal_config: DEFAULT_CLIENT_PORTAL_CONFIG,
      service_id: null,
    }, ['todo', 'doing', 'done']);
    expect(router.refresh).toHaveBeenCalledTimes(1);
    expect(success).toHaveBeenCalledWith('Project "Office migration" created successfully');
  });

  it('loads the same authorized choices in the intercepted modal and closes back on cancel', async () => {
    await mountPage(CreateProjectModalPage);

    expect(await within(openClientPicker()).findByRole('option', { name: /Allowed Client/ })).toBeInTheDocument();
    fireEvent.click(document.getElementById('client-picker-trigger')!);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(router.back).toHaveBeenCalledTimes(1);
    expect(router.replace).not.toHaveBeenCalled();
    expect(createProject).not.toHaveBeenCalled();
  });
});
