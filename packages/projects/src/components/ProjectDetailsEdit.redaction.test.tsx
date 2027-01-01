/* @vitest-environment jsdom */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { IProject } from '@alga-psa/types';

const h = vi.hoisted(() => ({
  update: vi.fn(),
  getContacts: vi.fn(async () => []),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, fallback: string) => fallback ?? key }) }));
vi.mock('../actions/projectActions', () => ({ updateProject: h.update, getProjectStatuses: async () => [], getProjectEditAccess: async () => ({ restrictedFields: [] }), searchProjectClientsForPicker: vi.fn() }));
vi.mock('../actions/stagingActions', () => ({ releaseAllProjectStaging: vi.fn() }));
vi.mock('../lib/serviceOptions', () => ({ loadServiceOptions: async () => [] }));
vi.mock('../context/ClientIntegrationContext', () => ({
  useClientIntegration: () => ({ getContactsByClient: h.getContacts, getAllContacts: h.getContacts }),
}));
vi.mock('@alga-psa/user-composition/actions', () => ({ getAllUsersBasic: async () => [], getUserAvatarUrlsBatchAction: vi.fn() }));
vi.mock('@alga-psa/tags/actions', () => ({ findTagsByEntityId: async () => [], isTagActionError: () => false }));
vi.mock('@alga-psa/tags/components', () => ({ TagManager: () => null }));
vi.mock('@alga-psa/tags/hooks', () => ({ useTagPermissions: vi.fn() }));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({ ClientPicker: () => <div data-testid="client-picker" /> }));
vi.mock('@alga-psa/ui/components/UserPicker', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/DatePicker', () => ({ DatePicker: () => null }));
vi.mock('@alga-psa/ui/components/Dialog', () => ({ Dialog: () => null }));
vi.mock('@alga-psa/ui/components/Drawer', () => ({
  DrawerFooter: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  DrawerHeader: ({ title, back, media, badges, actions }: any) => <div>{back}{media}{title}{badges}{actions}</div>,
}));
vi.mock('./settings/projects/ProjectTaskStatusSettings', () => ({ ProjectTaskStatusSettings: () => null }));
vi.mock('./ClientPortalConfigEditor', () => ({ default: () => null }));

import ProjectDetailsEdit from './ProjectDetailsEdit';

beforeEach(() => {
  vi.clearAllMocks();
  h.update.mockResolvedValue({ project_id: 'project-1', project_name: 'Renamed project' });
});
afterEach(cleanup);

const visibleFields = { project_id: 'project-1', project_name: 'Visible project', status: 'open' } as IProject;

it('saves visible edits while hidden inputs and their lookups stay absent', async () => {
  const onSave = vi.fn();
  const view = render(<ProjectDetailsEdit initialProject={visibleFields} onSave={onSave} onCancel={vi.fn()} />);
  const name = screen.getByLabelText('Project name *');
  expect(screen.queryByTestId('client-picker')).toBeNull();
  expect(screen.queryByLabelText('Budgeted hours')).toBeNull();
  expect(screen.queryByLabelText('Description')).toBeNull();

  await waitFor(() => expect((name as HTMLTextAreaElement).disabled).toBe(false));
  fireEvent.change(name, { target: { value: 'Renamed project' } });
  fireEvent.submit(view.container.querySelector('form')!);
  await waitFor(() => expect(onSave).toHaveBeenCalled());
  expect(h.update).toHaveBeenCalledExactlyOnceWith('project-1', { project_name: 'Renamed project' }, undefined);
  expect(h.getContacts).not.toHaveBeenCalled();
});

it('still requires a visible client and permits an intentional budget clear', async () => {
  const onSave = vi.fn();
  const view = render(<ProjectDetailsEdit
    initialProject={{ ...visibleFields, client_id: '', budgeted_hours: 60 }}
    onSave={onSave}
    onCancel={vi.fn()}
  />);
  await waitFor(() => expect((screen.getByLabelText('Project name *') as HTMLTextAreaElement).disabled).toBe(false));
  fireEvent.submit(view.container.querySelector('form')!);
  expect(screen.getByText('Please fill in the required fields:')).toBeTruthy();
  expect(h.update).not.toHaveBeenCalled();
  view.unmount();

  const allowed = render(<ProjectDetailsEdit
    initialProject={{ ...visibleFields, client_id: 'client-1', budgeted_hours: 60 }}
    onSave={onSave}
    onCancel={vi.fn()}
  />);
  await waitFor(() => expect((screen.getByLabelText('Budgeted hours') as HTMLInputElement).disabled).toBe(false));
  fireEvent.change(screen.getByLabelText('Budgeted hours'), { target: { value: '' } });
  fireEvent.submit(allowed.container.querySelector('form')!);
  await waitFor(() => expect(onSave).toHaveBeenCalled());
  expect(h.update).toHaveBeenCalledExactlyOnceWith('project-1', { budgeted_hours: null }, undefined);
});
