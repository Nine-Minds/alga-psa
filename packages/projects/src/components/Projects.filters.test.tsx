// @vitest-environment jsdom
import React from 'react';
import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ClientTagsProvider } from '@alga-psa/ui/context/ClientTagsContext';
import type { ClientPickerSearchFn } from '@alga-psa/ui/components/AsyncClientPicker';
import type { IProject } from '@alga-psa/types';
import Projects from './Projects';

// Keep real filter controls and Projects state/effects; replace remote data,
// unrelated page surfaces and the table (which exposes the rows it receives).
const h = vi.hoisted(() => ({
  t: (key: string, options?: string | { defaultValue?: string }) =>
    typeof options === 'string' ? options : options?.defaultValue ?? key,
  listViews: vi.fn(),
  getView: vi.fn(),
  isObsolete: vi.fn(),
  contacts: vi.fn(async () => []),
  search: vi.fn(async () => []),
  searchClients: vi.fn<ClientPickerSearchFn>(),
  tableMount: vi.fn(),
  tableClients: vi.fn(async (_ids: string[]) => []),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: h.t, i18n: { language: 'en' } }) }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: h.t }), useFormatters: () => ({ formatDate: (date: string) => date }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: (href: string) => window.history.replaceState(null, '', href) }),
  useSearchParams: () => new URLSearchParams(window.location.search),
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
  DataTable: ({ data, currentPage, pageSize, onVisibleRowsChange }: {
    data: IProject[]; currentPage: number; pageSize: number; onVisibleRowsChange?: (rows: IProject[]) => void;
  }) => {
    React.useEffect(() => { h.tableMount(); }, []);
    React.useEffect(() => { onVisibleRowsChange?.(data.slice(0, pageSize)); }, [data, pageSize, onVisibleRowsChange]);
    return <div data-testid="project-rows" data-page={currentPage}>
      {data.map(project => <div key={project.project_id}>{project.project_name}</div>)}
    </div>;
  },
}));
vi.mock('@alga-psa/ui/keyboard-shortcuts', () => ({
  ShortcutActiveRegion: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  usePageCreateShortcut: () => undefined,
}));
vi.mock('@alga-psa/list-views/actions/listViewActions', () => ({
  listListViews: h.listViews, getListView: h.getView, createListView: vi.fn(),
  deleteListView: vi.fn(), setMyDefaultListView: vi.fn(), updateListView: vi.fn(),
}));
vi.mock('@alga-psa/list-views/components', () => ({ ListViewMenu: () => <button id="projects-view-picker">Default view</button> }));
vi.mock('./ProjectQuickAdd', () => ({ default: () => null }));
vi.mock('./ProjectDetailsEdit', () => ({ default: () => null }));
vi.mock('./project-templates/ApplyTemplateDialog', () => ({ ApplyTemplateDialog: () => null }));
vi.mock('./ProjectClientCell', () => ({ ProjectClientCell: () => null }));
vi.mock('../context/ClientIntegrationContext', () => ({ useClientIntegration: () => ({
  getAllContacts: h.contacts, renderQuickAddContact: () => null,
}) }));
vi.mock('../actions/projectActions', () => ({
  isSavedProjectViewClientObsolete: h.isObsolete, getProjectTableClients: h.tableClients, searchProjectClientsForPicker: h.searchClients, searchProjectListIds: h.search, loadProjectListItemsByIds: vi.fn(), deleteProject: vi.fn(),
}));
vi.mock('@alga-psa/auth/lib/preCheckDeletion', () => ({ preCheckDeletion: vi.fn() }));
vi.mock('@alga-psa/user-composition/actions', () => ({
  findUserById: vi.fn(), getAllUsersBasic: vi.fn(async () => []), getUserAvatarUrlsBatchAction: vi.fn(async () => ({})),
}));
vi.mock('@alga-psa/tags/actions', () => ({
  findTagsByEntityIds: vi.fn(async () => []), findAllTagsByType: vi.fn(async () => []), isTagActionError: () => false,
}));
vi.mock('@alga-psa/tags/hooks', () => ({ useListTagPermissions: () => ({ permissions: [], loading: false }) }));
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
function mount(smartSearchAvailable = false, initialProjects = projects) {
  window.history.replaceState(null, '', '/msp/projects?search=Alpha&clientId=c1&page=3');
  return render(<Projects initialProjects={initialProjects}
    canCreateProjects={false} smartSearchAvailable={smartSearchAvailable} />);
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView ??= () => {};
  window.history.replaceState(null, '', '/msp/projects');
  h.tableMount.mockClear();
  h.tableClients.mockClear();
  h.listViews.mockReset().mockResolvedValue({ views: [], defaultViewId: null, canShare: false });
  h.getView.mockReset();
  h.isObsolete.mockReset();
  h.searchClients.mockReset().mockImplementation(async ({ ids }) => ({
    clients: clients.filter((client) => ids?.includes(client.client_id)),
    total: ids?.length ?? 0,
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('Projects filter interactions', () => {
  it('hydrates a saved filter and keeps search and tag controls with a 205-client directory', async () => {
    const directory = Array.from({ length: 205 }, (_, index) => ({
      client_id: `directory-${index}`, client_name: `Directory Client ${index}`, client_type: 'company',
    }));
    h.searchClients.mockImplementation(async ({ ids, search, tags, page = 0, pageSize = 25 }) => {
      const matches = directory.filter((client) => ids ? ids.includes(client.client_id)
        : (!search || client.client_name.includes(search))
          && (!tags?.length || client.client_id === 'directory-204'));
      return { clients: matches.slice(page * pageSize, (page + 1) * pageSize), total: matches.length };
    });
    const fetchClientTags = vi.fn(async () => []);
    window.history.replaceState(null, '', '/msp/projects?clientId=directory-204');
    render(
      <ClientTagsProvider value={{
        fetchClientTags,
        fetchClientTagOptions: async () => [{ tag_id: 'tag-1', tag_text: 'Priority', tagged_id: '', tagged_type: 'client' }],
      }}>
        <Projects initialProjects={projects} canCreateProjects={false} />
      </ClientTagsProvider>,
    );
    const selected = await screen.findByText('Directory Client 204');
    const initialSearchCalls = [...h.searchClients.mock.calls];
    fireEvent.click(selected);
    await screen.findByText('Directory Client 24');
    expect(h.searchClients).toHaveBeenCalledWith(expect.objectContaining({ page: 0, pageSize: 25 }));
    expect(screen.queryAllByText('Directory Client 204')).toHaveLength(1);

    fireEvent.change(screen.getByPlaceholderText('Search clients...'), { target: { value: 'Directory Client 2' } });
    await screen.findByText('Directory Client 200');
    const tagTrigger = document.getElementById('projects-filter-client-id-tag-filter-trigger');
    expect(tagTrigger).not.toBeNull();
    fireEvent.click(tagTrigger!);
    const tag = await screen.findByText('Priority');
    fireEvent.click(tag);
    await waitFor(() => expect(h.searchClients).toHaveBeenCalledWith(expect.objectContaining({
      search: 'Directory Client 2', tags: ['Priority'], page: 0,
    })));
    await waitFor(() => expect(screen.queryByText('Directory Client 200')).toBeNull());
    expect(initialSearchCalls).toEqual([[{ ids: ['directory-204'] }]]);
    expect(h.tableClients).not.toHaveBeenCalled();
    expect(fetchClientTags).not.toHaveBeenCalled();
  });

  it('requests table decoration only for the displayed page', async () => {
    const rows = Array.from({ length: 205 }, (_, index) => ({
      project_id: `project-${index}`, project_name: `Project ${index}`, client_id: `client-${index}`,
      client_name: index === 0 ? null : `Client ${index}`, is_inactive: false,
    })) as IProject[];
    render(<Projects initialProjects={rows} canCreateProjects={false} />);
    await waitFor(() => expect(h.tableClients).toHaveBeenCalledExactlyOnceWith(rows.slice(1, 10).map(({ client_id }) => client_id)));
    expect(h.searchClients).not.toHaveBeenCalled();
  });

  it('clears search, restores rows within the remaining client filter, resets pagination and updates the URL', async () => {
    const extraMatches = Array.from({ length: 20 }, (_, index) => ({
      ...projects[0], project_id: `p-extra-${index}`, project_name: `Alpha extra ${index}`,
    }));
    mount(false, [...projects, ...extraMatches]);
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
      expect(params.has('search')).toBe(false);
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

  it('renders every filter trigger alongside the search controls', async () => {
    const { container } = mount(true);
    await screen.findByText('Acme');
    for (const key of ['status', 'projectStatus', 'clientId', 'contactId', 'managerId', 'deadline', 'tags']) {
      expect(container.querySelector(`[data-list-filter="${key}"]`)).toBeTruthy();
    }
    // Optional local evidence export for Chromium layout checks with production
    // Tailwind CSS. No app server; named-view trigger and data sources are stubs.
    if (process.env.PROJECT_FILTER_LAYOUT_HTML) {
      const toolbar = screen.getByRole('button', { name: 'Clear search' }).parentElement!.parentElement!;
      fs.writeFileSync(process.env.PROJECT_FILTER_LAYOUT_HTML, toolbar.outerHTML);
    }
    expect(container.querySelector('[data-list-filter="clientId"] [role="combobox"]')).toBeTruthy();
  });
});

describe.each(['personal default', 'direct link'])('Projects saved view via %s', (entry) => {
  it.each([
    { label: 'confirmed deleted client', obsolete: true, clientId: 'deleted', rows: ['Late client', 'Other client'] },
    { label: 'client beyond page one', obsolete: false, clientId: 'directory-204', rows: ['Late client'] },
    { label: 'failed lookup', obsolete: undefined, clientId: 'directory-204', rows: ['Late client'] },
    { label: 'returned lookup error', obsolete: { actionError: 'Lookup unavailable' }, clientId: 'directory-204', rows: ['Late client'] },
    { label: 'returned authorization refusal', obsolete: { permissionError: 'Access unavailable' }, clientId: 'directory-204', rows: ['Late client'] },
  ])('applies the correct filters and rows for $label', async ({ obsolete, clientId, rows }) => {
    const view = {
      view_id: 'saved-view', list_key: 'projects', name: 'Saved view',
      settings: { filters: { clientId, status: 'inactive' as const }, pageSize: 25 },
    };
    if (entry === 'direct link') {
      window.history.replaceState(null, '', '/msp/projects?view=saved-view');
    }
    const collection = { views: [view], defaultViewId: entry === 'personal default' ? view.view_id : null, canShare: false };
    let completeLookup!: () => void;
    h.isObsolete.mockReturnValue(new Promise((resolve, reject) => {
      completeLookup = () => {
        if (obsolete === undefined) reject(new Error('Lookup failed'));
        else resolve(obsolete);
      };
    }));
    const initialProjects = [
      { project_id: 'p1', project_name: 'Late client', client_id: 'directory-204', is_inactive: true },
      { project_id: 'p2', project_name: 'Other client', client_id: 'c2', is_inactive: true },
      { project_id: 'p3', project_name: 'Active project', client_id: 'directory-204', is_inactive: false },
    ] as IProject[];

    h.listViews.mockResolvedValue(collection);
    const initialListViews = entry === 'direct link' ? { collection, view, invalidView: false } : undefined;
    render(<Projects initialListViews={initialListViews as never} initialProjects={initialProjects} canCreateProjects={false} />);

    await waitFor(() => expect(h.isObsolete).toHaveBeenCalledExactlyOnceWith(clientId));
    expect(h.tableMount).toHaveBeenCalledTimes(1);
    await act(async () => completeLookup());

    await waitFor(() => {
      const params = new URLSearchParams(window.location.search);
      // A seeded view only reapplies when live validation removes a filter.
      if (entry === 'personal default' || obsolete === true) expect(h.tableMount).toHaveBeenCalledTimes(2);
      expect(params.get('view') ?? collection.defaultViewId).toBe(view.view_id);
      expect(params.get('status')).toBeNull();
      expect(params.get('clientId')).toBeNull();
      expect(screen.getByText('Inactive projects')).toBeTruthy();
      expect(Array.from(screen.getByTestId('project-rows').children, row => row.textContent)).toEqual(rows);
    });
    expect(h.isObsolete).toHaveBeenCalledExactlyOnceWith(clientId);
    expect(h.getView).not.toHaveBeenCalled();
  });
});
