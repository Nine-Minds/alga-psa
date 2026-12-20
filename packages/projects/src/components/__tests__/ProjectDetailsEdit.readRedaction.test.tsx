// @vitest-environment jsdom
import React, { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { IProject } from '@alga-psa/types';
import { ClientPickerSearchProvider } from '@alga-psa/ui/context/ClientPickerSearchContext';

const controls = vi.hoisted(() => ({
  update: vi.fn(),
  searchClients: vi.fn(async () => ({ clients: [{ client_id: 'client', client_name: 'Restricted client' }], total: 1 })),
  getUsers: vi.fn(async () => [{ user_id: 'manager', first_name: 'Restricted', last_name: 'manager', user_type: 'internal', tenant: 'tenant' }]),
  getContacts: vi.fn(async () => [{ contact_name_id: 'contact', full_name: 'Restricted contact' }]),
}));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (_: string, fallback: string) => fallback }) }));
vi.mock('../../actions/projectActions', () => ({
  updateProject: controls.update,
  getProjectStatuses: async () => [{ status_id: 'status', name: 'Active' }],
  getAuthorizedProjectTags: async () => [],
  getAuthorizedProjectTagSuggestions: async () => [],
}));
vi.mock('../../actions/stagingActions', () => ({ releaseAllProjectStaging: vi.fn() }));
vi.mock('../../lib/serviceOptions', () => ({ loadServiceOptions: async () => [] }));
vi.mock('@alga-psa/user-composition/actions', () => ({
  getAllUsersBasic: controls.getUsers, getUserAvatarUrlsBatchAction: async () => new Map(),
}));
vi.mock('../../context/ClientIntegrationContext', () => ({
  useClientIntegration: () => ({ getContactsByClient: controls.getContacts, getAllContacts: controls.getContacts }),
}));
vi.mock('@alga-psa/tags/components', () => ({ TagManager: () => null }));
vi.mock('@alga-psa/tags/hooks', () => ({ useTagPermissions: vi.fn() }));
vi.mock('@alga-psa/tags/actions', () => ({ isTagActionError: () => false }));
vi.mock('../settings/projects/ProjectTaskStatusSettings', () => ({ ProjectTaskStatusSettings: () => null }));
vi.mock('../ClientPortalConfigEditor', () => ({ default: () => null }));
vi.mock('react-hot-toast', () => ({ toast: Object.assign(vi.fn(), { success: vi.fn() }) }));

import ProjectDetailsEdit from '../ProjectDetailsEdit';

const filled = {
  project_id: 'project', project_name: 'Populated project', status: 'status', client_id: 'client',
  contact_name_id: 'contact', assigned_to: 'manager', description: 'Stored description',
  budgeted_hours: 240, start_date: new Date('2026-01-01'),
} as IProject;

function Editor({ initial }: { initial: IProject }) {
  const [project, setProject] = useState(initial);
  const [revision, setRevision] = useState(0);
  return <>
    <output data-testid="current-project">{JSON.stringify(project)}</output>
    <ClientPickerSearchProvider value={{ searchClients: controls.searchClients }}>
      <ProjectDetailsEdit key={revision} initialProject={project}
        onSave={saved => { setProject(saved); setRevision(revision + 1); }} onCancel={() => {}} />
    </ClientPickerSearchProvider>
  </>;
}

vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it('renders populated unrestricted selections from the actual lookup controls', async () => {
  render(<Editor initial={filled} />);
  for (const label of ['Restricted client', 'Restricted contact', 'Restricted manager']) {
    expect(await screen.findAllByText(label)).toBeTruthy();
  }
});

it.each([
  ['clients.client_name', 'Restricted client', 'client_id'],
  ['contacts.full_name', 'Restricted contact', 'contact_name_id'],
  ['assigned_user_name', 'Restricted manager', 'assigned_to'],
])('does not reconstruct %s through lookup controls before or after save', async (_alias, secret, field) => {
  const initial = { ...filled, hiddenEditFields: [field, 'budgeted_hours', 'start_date'],
    budgeted_hours: null, start_date: null };
  controls.update.mockResolvedValue({ ...initial, description: 'Changed description', products_moved_to_hold: 2 });
  const view = render(<Editor initial={initial} />);
  // Visible selectors must finish loading before checking that the protected selection stays absent.
  const visible = secret === 'Restricted contact' ? 'Restricted manager' : 'Restricted contact';
  expect(await screen.findAllByText(visible)).toBeTruthy();
  expect(screen.queryAllByText(secret)).toHaveLength(0);

  fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Changed description' } });
  fireEvent.submit(view.container.querySelector('form')!);
  await waitFor(() => expect(controls.update).toHaveBeenCalledWith('project', { description: 'Changed description' }));
  await waitFor(() => expect(screen.getByTestId('current-project').textContent).toContain('Changed description'));
  expect(screen.queryAllByText(secret)).toHaveLength(0);
  expect(screen.getByTestId('current-project').textContent).toContain('"products_moved_to_hold":2');
});
