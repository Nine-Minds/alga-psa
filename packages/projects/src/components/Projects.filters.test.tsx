// @vitest-environment jsdom
import React from 'react';
import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { IProject } from '@alga-psa/types';
import Projects from './Projects';

// Keep real filter controls and Projects state/effects; replace remote data,
// unrelated page surfaces and the table (which exposes the rows it receives).
const h = vi.hoisted(() => ({
  t: (key: string, options?: string | { defaultValue?: string }) =>
    typeof options === 'string' ? options : options?.defaultValue ?? key,
  contacts: vi.fn(async () => []),
  search: vi.fn(async () => []),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: h.t, i18n: { language: 'en' } }) }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: h.t }), useFormatters: () => ({ formatDate: (date: string) => date }),
}));
vi.mock('next/dynamic', () => ({ default: () => () => <div data-testid="smart-results">Scored projects</div> }));
vi.mock('next/link', () => ({ default: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock('@alga-psa/ui', () => ({
  DeleteEntityDialog: () => null,
  useDrawer: () => ({ openDrawer: vi.fn(), closeDrawer: vi.fn() }),
  useClientDrawer: () => ({ openClientDrawer: vi.fn() }),
}));
vi.mock('@alga-psa/ui/components', async () => ({
  TagFilter: (await import('@alga-psa/ui/components/tags/TagFilter')).TagFilter,
}));
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ data, currentPage }: { data: IProject[]; currentPage: number }) => (
    <div data-testid="project-rows" data-page={currentPage}>
      {data.map(project => <div key={project.project_id}>{project.project_name}</div>)}
    </div>
  ),
}));
vi.mock('@alga-psa/ui/keyboard-shortcuts', () => ({
  ShortcutActiveRegion: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  usePageCreateShortcut: () => undefined,
}));
vi.mock('@alga-psa/list-views/hooks', () => ({ useListViews: () => ({}) }));
vi.mock('@alga-psa/list-views/components', () => ({ ListViewPicker: () => <button id="projects-view-picker">Default view</button> }));
vi.mock('./ProjectQuickAdd', () => ({ default: () => null }));
vi.mock('./ProjectDetailsEdit', () => ({ default: () => null }));
vi.mock('./project-templates/ApplyTemplateDialog', () => ({ ApplyTemplateDialog: () => null }));
vi.mock('./ProjectClientCell', () => ({ ProjectClientCell: () => null }));
vi.mock('../context/ClientIntegrationContext', () => ({ useClientIntegration: () => ({
  getAllContacts: h.contacts, renderQuickAddContact: () => null,
}) }));
vi.mock('../actions/projectActions', () => ({
  searchProjectListIds: h.search, loadProjectListItemsByIds: vi.fn(), deleteProject: vi.fn(),
}));
vi.mock('@alga-psa/auth/lib/preCheckDeletion', () => ({ preCheckDeletion: vi.fn() }));
vi.mock('@alga-psa/user-composition/actions', () => ({
  findUserById: vi.fn(), getAllUsersBasic: vi.fn(async () => []), getUserAvatarUrlsBatchAction: vi.fn(async () => ({})),
}));
vi.mock('@alga-psa/tags/actions', () => ({
  findTagsByEntityIds: vi.fn(async () => []), findAllTagsByType: vi.fn(async () => []), isTagActionError: () => false,
}));
vi.mock('@alga-psa/tags/hooks', () => ({ useTagPermissions: () => undefined }));
vi.mock('@alga-psa/tags/components', () => ({ TagManager: () => null }));

const projects = [
  { project_id: 'p1', project_name: 'Alpha rollout', client_id: 'c1', is_inactive: false },
  { project_id: 'p2', project_name: 'Beta migration', client_id: 'c1', is_inactive: false },
  { project_id: 'p3', project_name: 'Other client', client_id: 'c2', is_inactive: false },
] as IProject[];
const clients = [
  { client_id: 'c1', client_name: 'Acme', client_type: 'company' as const, is_inactive: false, logoUrl: null },
  { client_id: 'c2', client_name: 'Other', client_type: 'company' as const, is_inactive: false, logoUrl: null },
];
function mount(smartSearchAvailable = false) {
  return render(<Projects initialProjects={projects} clients={clients} projectClientMetadata={clients}
    initialFilters={{ searchQuery: 'Alpha', clientId: 'c1', page: 3 }}
    canCreateProjects={false} smartSearchAvailable={smartSearchAvailable} />);
}

beforeEach(() => window.history.replaceState(null, '', '/msp/projects'));
afterEach(cleanup);

describe('Projects filter interactions', () => {
  it('clears search, restores rows within the remaining client filter, resets pagination and updates the URL', async () => {
    mount();
    expect(screen.getByText('Alpha rollout')).toBeTruthy();
    expect(screen.queryByText('Beta migration')).toBeNull();
    expect(screen.getByTestId('project-rows').getAttribute('data-page')).toBe('3');
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('');
    expect(screen.getByText('Alpha rollout')).toBeTruthy();
    expect(screen.getByText('Beta migration')).toBeTruthy();
    expect(screen.queryByText('Other client')).toBeNull();
    expect(screen.getByTestId('project-rows').getAttribute('data-page')).toBe('1');
    expect(screen.queryByRole('button', { name: 'Clear search' })).toBeNull();
    await waitFor(() => {
      const params = new URLSearchParams(window.location.search);
      expect(params.has('searchQuery')).toBe(false);
      expect(params.get('clientId')).toBe('c1');
    });
  });

  it('returns from Smart Search to the ordinary list when search is cleared', async () => {
    mount(true);
    fireEvent.click(screen.getByRole('button', { name: 'Smart search' }));
    expect(screen.getByTestId('smart-results')).toBeTruthy();
    expect(screen.queryByTestId('project-rows')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    await waitFor(() => expect(screen.queryByTestId('smart-results')).toBeNull());
    expect(screen.getByText('Alpha rollout')).toBeTruthy();
    expect(screen.getByText('Beta migration')).toBeTruthy();
    expect(screen.queryByText('Other client')).toBeNull();
  });

  it('renders every filter trigger alongside the search controls', () => {
    const { container } = mount(true);
    for (const label of ['Active projects', 'All open statuses', 'Acme', 'Filter by contact', 'All managers', 'Filter by deadline', 'Filter']) {
      expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    }
    // Optional local evidence export for Chromium layout checks with production
    // Tailwind CSS. No app server; named-view trigger and data sources are stubs.
    if (process.env.PROJECT_FILTER_LAYOUT_HTML) {
      const toolbar = screen.getByRole('button', { name: 'Clear search' }).parentElement!.parentElement!;
      fs.writeFileSync(process.env.PROJECT_FILTER_LAYOUT_HTML, toolbar.outerHTML);
    }
    expect(container.querySelector('#project-client-filter')).toBeTruthy();
  });
});
