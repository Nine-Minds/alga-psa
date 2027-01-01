/* @vitest-environment jsdom */
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import type { IProject } from '@alga-psa/types';
import Drawer from '@alga-psa/ui/components/Drawer';
import ProjectDetailsEdit from './ProjectDetailsEdit';
import { updateProject } from '../actions/projectActions';
import { addStatusToProject, createTenantProjectStatus } from '../actions/projectTaskStatusActions';

vi.mock('../actions/projectActions', () => ({
  updateProject: vi.fn(),
  getProjectStatuses: async () => [],
  getProjectMetadata: async () => ({ phases: [] }),
}));
vi.mock('../actions/projectTaskStatusActions', () => ({
  getProjectStatusMappings: async () => [],
  getTenantProjectStatuses: async () => [],
  createTenantProjectStatus: vi.fn(async () => ({ status_id: 'review', name: 'Review' })),
  addStatusToProject: vi.fn(async () => ({ project_status_mapping_id: 'column' })),
}));
vi.mock('../actions/stagingActions', () => ({ releaseAllProjectStaging: vi.fn() }));
vi.mock('../lib/serviceOptions', () => ({ loadServiceOptions: async () => [] }));
vi.mock('../context/ClientIntegrationContext', () => ({ useClientIntegration: () => ({}) }));
vi.mock('@alga-psa/user-composition/actions', () => ({ getAllUsersBasic: async () => [] }));
vi.mock('@alga-psa/tags/actions', () => ({ findTagsByEntityId: async () => [], isTagActionError: () => false }));
vi.mock('@alga-psa/tags/components', () => ({ TagManager: () => null }));
vi.mock('@alga-psa/tags/hooks', () => ({ useTagPermissions: vi.fn() }));

beforeAll(async () => {
  await i18next.use(initReactI18next).init({ lng: 'en', resources: {} });
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
});
afterEach(cleanup);

it('saves a new status in the drawer without submitting or discarding the project draft', async () => {
  const onSave = vi.fn();
  const onCancel = vi.fn();
  render(
    <Drawer isOpen title="Edit project" onClose={onCancel}>
      <ProjectDetailsEdit
        initialProject={{ project_id: 'project-1', project_name: 'Original' } as IProject}
        onSave={onSave}
        onCancel={onCancel}
      />
    </Drawer>
  );
  const projectName = screen.getByLabelText('Project name *');
  fireEvent.change(projectName, { target: { value: 'Draft' } });
  fireEvent.click(await screen.findByRole('button', { name: 'New status' }));

  const dialog = screen.getByRole('dialog', { name: 'New status' });
  // Drawer dialogs render inline. Browsers can bypass React's submit handler for nested forms.
  expect(dialog.closest('form')).toBeNull();
  const save = within(dialog).getByRole('button', { name: 'Save' });
  fireEvent.click(save);
  expect(within(dialog).getByText('Status name is required')).toBeVisible();
  fireEvent.click(within(dialog).getByRole('button', { name: 'Status name' }));
  const name = within(dialog).getByRole('textbox', { name: /Status name/ });
  expect(name).toHaveFocus();
  expect(createTenantProjectStatus).not.toHaveBeenCalled();

  fireEvent.change(name, { target: { value: 'Review' } });
  fireEvent.click(save);
  await waitFor(() => expect(addStatusToProject).toHaveBeenCalledExactlyOnceWith(
    'project-1', { status_id: 'review' }, null
  ));
  expect(createTenantProjectStatus).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: 'Review' }));
  expect(dialog).not.toBeInTheDocument();
  expect(projectName).toHaveValue('Draft');
  expect(updateProject).not.toHaveBeenCalled();
  expect(onSave).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.getByRole('dialog', { name: 'Unsaved changes' })).toBeVisible();
  expect(onCancel).not.toHaveBeenCalled();
});
