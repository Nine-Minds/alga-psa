/* @vitest-environment jsdom */

import React from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IProject, ITag, ListViewSummary } from '@alga-psa/types';

const searchState = vi.hoisted(() => ({ result: [] as string[] }));

vi.mock('next/link', () => ({ default: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a> }));
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ data, columns }: any) => {
    const nameColumn = columns.find((column: any) => column.dataIndex === 'project_name');
    return <div data-testid="projects-table">{data.map((record: IProject, index: number) => (
      <div key={record.project_id ?? index} data-testid="project-row">
        {nameColumn.render(record.project_name, record)}
      </div>
    ))}</div>;
  },
}));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ children, ...props }: any) => <button {...props}>{children}</button> }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/Input', () => ({ Input: (props: any) => <input {...props} /> }));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({ ClientPicker: () => null }));
vi.mock('@alga-psa/ui/components/ContactPicker', () => ({ ContactPicker: () => null }));
vi.mock('@alga-psa/ui/components/UserPicker', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/DatePicker', () => ({ DatePicker: () => null }));
vi.mock('@alga-psa/ui/components', () => ({ TagFilter: () => null }));
vi.mock('@alga-psa/ui/components/ClientNameCell', () => ({ default: ({ children }: any) => <>{children}</> }));
vi.mock('@alga-psa/ui/components/DropdownMenu', () => ({
  DropdownMenu: ({ children }: any) => <>{children}</>,
  DropdownMenuTrigger: ({ children }: any) => <>{children}</>,
  DropdownMenuContent: ({ children }: any) => <>{children}</>,
  DropdownMenuItem: ({ children }: any) => <>{children}</>,
}));
vi.mock('@alga-psa/ui/components/Drawer', () => ({ default: () => null }));
vi.mock('@alga-psa/ui', () => ({
  DeleteEntityDialog: () => null,
  useDrawer: () => ({ openDrawer: vi.fn(), closeDrawer: vi.fn() }),
  useClientDrawer: () => vi.fn(),
}));
vi.mock('@alga-psa/ui/lib/errorHandling', () => ({ handleError: vi.fn(), isActionMessageError: (value: any) => Boolean(value?.actionError), isActionPermissionError: (value: any) => Boolean(value?.permissionError) }));
vi.mock('@alga-psa/ui/keyboard-shortcuts', () => ({ ShortcutActiveRegion: ({ children }: any) => <>{children}</>, usePageCreateShortcut: vi.fn() }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useFormatters: () => ({ formatDate: () => 'date' }),
  useTranslation: () => ({ t: (_key: string, options?: any) => options?.defaultValue ?? _key }),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (_key: string, options?: any) => options?.defaultValue ?? _key }) }));
vi.mock('@alga-psa/projects/actions/projectActions', () => ({ deleteProject: vi.fn(), loadProjectListItemsByIds: vi.fn(), searchProjectListIds: vi.fn(async () => searchState.result) }));
vi.mock('@alga-psa/user-composition/actions', () => ({ findUserById: vi.fn(), getAllUsersBasic: vi.fn().mockResolvedValue([]), getUserAvatarUrlsBatchAction: vi.fn() }));
vi.mock('@alga-psa/tags/actions', () => ({ findTagsByEntityIds: vi.fn().mockResolvedValue([]), findAllTagsByType: vi.fn().mockResolvedValue([]), findExistingSavedFilterTagIds: vi.fn(), isTagActionError: () => false }));
vi.mock('@alga-psa/tags/components', () => ({ TagManager: () => null }));
vi.mock('@alga-psa/tags/hooks', () => ({ useTagPermissions: vi.fn() }));
vi.mock('react-hot-toast', () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
vi.mock('@alga-psa/ui/components/SmartSearchResults', () => ({}));
vi.mock('@alga-psa/auth/lib/preCheckDeletion', () => ({ preCheckDeletion: vi.fn() }));
vi.mock('./ProjectQuickAdd', () => ({ default: () => null }));
vi.mock('./ProjectDetailsEdit', () => ({ default: () => null }));
vi.mock('./DeadlineFilter', () => ({ DeadlineFilter: () => null }));
vi.mock('./project-templates/ApplyTemplateDialog', () => ({ ApplyTemplateDialog: () => null }));
vi.mock('../context/ClientIntegrationContext', () => ({ useClientIntegration: () => ({
  getAllContacts: vi.fn().mockResolvedValue([]),
  getContactByContactNameId: vi.fn(),
  renderQuickAddContact: () => null,
  renderClientDetails: () => null,
}) }));
vi.mock('@alga-psa/list-views/actions/listViewActions', () => ({
  listListViews: vi.fn().mockResolvedValue({ views: [], defaultViewId: null, canShare: false }),
  getListView: vi.fn(),
  createListView: vi.fn(),
  updateListView: vi.fn(),
  deleteListView: vi.fn(),
  setMyDefaultListView: vi.fn(),
}));
vi.mock('@alga-psa/list-views/components', () => ({ ListViewPicker: () => null }));
vi.mock('@enterprise/components/smartSearch/SmartSearchResults', () => ({ SmartSearchResults: () => null }));

import Projects from './Projects';
import { findExistingSavedFilterTagIds, findTagsByEntityIds } from '@alga-psa/tags/actions';
import { listListViews, updateListView } from '@alga-psa/list-views/actions';
import { toast } from 'react-hot-toast';
import { searchProjectListIds } from '../actions/projectActions';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/');
});

describe('Projects consumer with redacted project records', () => {
  it('renders the wildcard-suppressed list as empty', () => {
    render(<Projects initialProjects={[]} />);
    expect(screen.getByTestId('projects-table').children).toHaveLength(0);
    expect(screen.queryByTestId('project-row')).toBeNull();
  });

  it('filters, sorts, and renders project_name-redacted rows without exposing a hidden name', () => {
    const projects = [
      { project_id: 'p2', project_number: 'PRJ-2', is_inactive: false } as IProject,
      { project_id: 'p1', project_name: 'Visible project', project_number: 'PRJ-1', is_inactive: false } as IProject,
    ];
    render(<Projects initialProjects={projects} />);

    const links = screen.getAllByRole('link');
    expect(links.map((link) => link.textContent)).toEqual(['Project name hidden', 'Visible project']);
    expect(links[0].getAttribute('href')).toBe('/msp/projects/p2');
    expect(document.body.textContent).not.toContain('Secret project name');
  });

  it('filters on the definition id and a same-text replacement does not match', () => {
    const original = 'a0000000-0000-4000-8000-000000000001';
    const replacement = 'a0000000-0000-4000-8000-000000000002';
    const projects = [
      { project_id: 'p1', project_name: 'Original tag', is_inactive: false } as IProject,
      { project_id: 'p2', project_name: 'Replacement tag', is_inactive: false } as IProject,
    ];
    const tags: ITag[] = [
      { tag_id: 'mapping-1', definition_tag_id: original, tag_text: 'Priority', tagged_id: 'p1', tagged_type: 'project' },
      { tag_id: 'mapping-2', definition_tag_id: replacement, tag_text: 'Priority', tagged_id: 'p2', tagged_type: 'project' },
    ];
    vi.mocked(findTagsByEntityIds).mockResolvedValueOnce(tags);
    render(<Projects
      initialProjects={projects}
      initialFilters={{ tagIds: [original] }}
      initialProjectTags={{ p1: [tags[0]], p2: [tags[1]] }}
    />);

    expect(screen.getByText('Original tag')).toBeTruthy();
    expect(screen.queryByText('Replacement tag')).toBeNull();
  });

  it('renders no row for a hidden-name search result and preserves visible project-number search', async () => {
    vi.useFakeTimers();
    const hiddenName = 'Project Nacre-9162 Lantern';
    const project = { project_id: 'p-hidden', project_number: 'PRJ-9163', is_inactive: false } as IProject;

    searchState.result = [];
    const view = render(<Projects initialProjects={[project]} initialFilters={{ status: 'all', projectStatus: 'all', searchQuery: hiddenName }} />);
    await vi.advanceTimersByTimeAsync(350);
    expect(searchProjectListIds).toHaveBeenCalledWith(hiddenName);
    expect(screen.queryByTestId('project-row')).toBeNull();

    view.unmount();
    const fragmentView = render(<Projects initialProjects={[project]} initialFilters={{ status: 'all', projectStatus: 'all', searchQuery: 'Nacre-9162' }} />);
    await vi.advanceTimersByTimeAsync(350);
    expect(searchProjectListIds).toHaveBeenLastCalledWith('Nacre-9162');
    expect(screen.queryByTestId('project-row')).toBeNull();

    searchState.result = ['p-hidden'];
    fragmentView.unmount();
    render(<Projects initialProjects={[project]} initialFilters={{ status: 'all', projectStatus: 'all', searchQuery: 'PRJ-9163' }} />);
    await vi.advanceTimersByTimeAsync(350);
    expect(screen.getByTestId('project-row')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Project name hidden' })).toBeTruthy();
    vi.useRealTimers();
  });
});

describe('Projects saved-view hydration', () => {
  it.each(['success', 'failure'] as const)('waits for a delayed tag lookup and handles %s', async (outcome) => {
    const validTag = 'a0000000-0000-4000-8000-000000000001';
    const staleTag = 'a0000000-0000-4000-8000-000000000002';
    const view: ListViewSummary = {
      view_id: 'view-1',
      list_key: 'projects',
      name: 'Tagged projects',
      visibility: 'private',
      owner_user_id: 'me',
      owner_name: 'Me',
      settings: { filters: { tagIds: [validTag, staleTag] } },
      schema_version: 2,
      created_at: '2026-09-22T00:00:00.000Z',
      updated_at: '2026-09-22T00:00:00.000Z',
      isOwner: true,
      canEdit: true,
      isMyDefault: true,
    };
    vi.mocked(listListViews).mockResolvedValueOnce({ views: [view], defaultViewId: view.view_id, canShare: false });

    let resolveLookup!: (tags: { project: string[] }) => void;
    let rejectLookup!: (error: Error) => void;
    vi.mocked(findExistingSavedFilterTagIds).mockReturnValueOnce(new Promise((resolve, reject) => {
      resolveLookup = resolve;
      rejectLookup = reject;
    }));

    const projects = [
      { project_id: 'p1', project_name: 'Tagged project', is_inactive: false } as IProject,
      { project_id: 'p2', project_name: 'Untagged project', is_inactive: false } as IProject,
    ];
    const tag: ITag = {
      tag_id: 'mapping-1', definition_tag_id: validTag,
      tag_text: 'Priority', tagged_id: 'p1', tagged_type: 'project',
    };
    vi.mocked(findTagsByEntityIds).mockResolvedValueOnce([tag]);
    render(<Projects initialProjects={projects} initialProjectTags={{ p1: [tag] }} />);

    await waitFor(() => expect(findExistingSavedFilterTagIds).toHaveBeenCalledExactlyOnceWith({ project: [validTag, staleTag] }));
    expect(screen.getByText('Tagged project')).toBeTruthy();
    expect(screen.getByText('Untagged project')).toBeTruthy();
    expect(new URLSearchParams(window.location.search).has('view')).toBe(false);
    expect(toast).not.toHaveBeenCalled();

    const logError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await act(async () => {
        if (outcome === 'success') resolveLookup({ project: [validTag] });
        else rejectLookup(new Error('lookup unavailable'));
      });
      const url = new URLSearchParams(window.location.search);
      expect(url.get('view')).toBe(view.view_id);
      expect(url.get('tagIds')).toBe(outcome === 'success' ? validTag : [validTag, staleTag].join(','));
      expect(screen.getByText('Tagged project')).toBeTruthy();
      expect(screen.queryByText('Untagged project')).toBeNull();
      expect(toast).toHaveBeenCalledTimes(outcome === 'success' ? 1 : 0);
      expect(updateListView).not.toHaveBeenCalled();
    } finally {
      logError.mockRestore();
    }
  });
});
