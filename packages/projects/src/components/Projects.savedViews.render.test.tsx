/* @vitest-environment jsdom */
/** Saved views and tags on the project list: the real list, view and address hooks over stand-in data. */

import React from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IProject, ITag, ListViewSummary } from '@alga-psa/types';

const searchState = vi.hoisted(() => ({ result: [] as string[] }));
const capability = vi.hoisted(() => ({ served: false }));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('next/link', () => ({ default: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a> }));
vi.mock('@alga-psa/ui/hooks/useCapability', () => ({ useCapability: () => ({ enabled: capability.served, admitted: capability.served, resolved: true }) }));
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
  useTranslation: () => ({
    t: (_key: string, options?: any) => String(options?.defaultValue ?? _key)
      .replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(options?.[name] ?? '')),
  }),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (_key: string, options?: any) => options?.defaultValue ?? _key }) }));
vi.mock('@alga-psa/projects/actions/projectActions', () => ({
  deleteProject: vi.fn(),
  loadProjectListItemsByIds: vi.fn(),
  searchProjectListIds: vi.fn(async () => searchState.result),
  searchProjectClientsForPicker: vi.fn().mockResolvedValue({ clients: [], total: 0 }),
  getProjectTableClients: vi.fn().mockResolvedValue([]),
  isSavedProjectViewClientObsolete: vi.fn(),
}));
vi.mock('@alga-psa/user-composition/actions', () => ({ findUserById: vi.fn(), getAllUsersBasic: vi.fn().mockResolvedValue([]), getUserAvatarUrlsBatchAction: vi.fn() }));
vi.mock('@alga-psa/tags/actions', async () => ({
  findTagsByEntityIds: vi.fn().mockResolvedValue([]),
  findAllTagsByType: vi.fn().mockResolvedValue([]),
  findExistingSavedFilterTagIds: vi.fn(),
  isTagActionError: (await import('@alga-psa/tags/actions/tagActionErrors')).isTagActionError,
}));
vi.mock('@alga-psa/tags/components', () => ({ TagManager: () => null }));
vi.mock('@alga-psa/tags/hooks', () => ({ useListTagPermissions: () => ({ permissions: undefined, loading: false }) }));
vi.mock('react-hot-toast', () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
vi.mock('@alga-psa/ui/components/SmartSearchResults', () => ({}));
vi.mock('@alga-psa/auth/lib/preCheckDeletion', () => ({ preCheckDeletion: vi.fn() }));
vi.mock('./ProjectQuickAdd', () => ({ default: () => null }));
vi.mock('./ProjectDetailsEdit', () => ({ default: () => null }));
vi.mock('./ProjectClientCell', () => ({ ProjectClientCell: () => null }));
vi.mock('./project-templates/ApplyTemplateDialog', () => ({ ApplyTemplateDialog: () => null }));
vi.mock('../context/ClientIntegrationContext', () => ({ useClientIntegration: () => ({
  getAllContacts: vi.fn().mockResolvedValue([]),
  getContactByContactNameId: vi.fn(),
  renderQuickAddContact: () => null,
  renderClientDetails: () => null,
}) }));
vi.mock('../../../list-views/src/actions/listViewActions', () => ({
  listListViews: vi.fn(),
  getListView: vi.fn(),
  createListView: vi.fn(),
  updateListView: vi.fn(),
  deleteListView: vi.fn(),
  setMyDefaultListView: vi.fn(),
}));
vi.mock('@alga-psa/list-views/components', () => ({ ListViewMenu: () => null }));
vi.mock('@enterprise/components/smartSearch/SmartSearchResults', () => ({ SmartSearchResults: () => null }));

import Projects from './Projects';
import { isSavedProjectViewClientObsolete } from '../actions/projectActions';
import { findAllTagsByType, findExistingSavedFilterTagIds, findTagsByEntityIds } from '@alga-psa/tags/actions';
import { listListViews, updateListView } from '../../../list-views/src/actions/listViewActions';
import { toast } from 'react-hot-toast';

const KEPT = 'a0000000-0000-4000-8000-000000000001';
const GONE = 'a0000000-0000-4000-8000-000000000002';
const REPLACEMENT = 'a0000000-0000-4000-8000-000000000003';

const projects = [
  { project_id: 'p1', project_name: 'Tagged project', is_inactive: false } as IProject,
  { project_id: 'p2', project_name: 'Same text project', is_inactive: false } as IProject,
];
const assigned = (id: string, definition: string, project: string, text = 'Priority') =>
  ({ tag_id: id, definition_tag_id: definition, tag_text: text, tagged_id: project, tagged_type: 'project' }) as ITag;
const tags = [assigned('mapping-1', KEPT, 'p1'), assigned('mapping-2', REPLACEMENT, 'p2')];
const byProject = { p1: [tags[0]], p2: [tags[1]] };

const view = (extra: Partial<ListViewSummary> = {}) => ({
  view_id: '11111111-1111-4111-8111-111111111111',
  list_key: 'projects',
  name: 'Tagged projects',
  visibility: 'private',
  owner_user_id: 'me',
  owner_name: 'Me',
  settings: { filters: { tagIds: [KEPT, GONE] } },
  schema_version: 2,
  created_at: '2026-09-22T00:00:00.000Z',
  updated_at: '2026-09-22T00:00:00.000Z',
  isOwner: true,
  canEdit: true,
  isMyDefault: true,
  ...extra,
}) as ListViewSummary<any>;

const collection = (listed: ListViewSummary<any>) => ({ views: [listed], defaultViewId: listed.view_id, canShare: false });
const address = () => new URLSearchParams(window.location.search);
const shown = () => screen.queryAllByRole('link').map((link) => link.textContent).filter((text) => text?.endsWith('project'));
const message = 'Some items in "Tagged projects" no longer exist and were skipped: Tags';

function open(search = '', props: Partial<React.ComponentProps<typeof Projects>> = {}) {
  window.history.replaceState(null, '', `/msp/projects${search}`);
  return render(<Projects initialProjects={projects} initialProjectTags={byProject} {...props} />);
}
/** As the page does: the views, and the one it opens with, come with the first render. */
const openedByServer = (listed: ListViewSummary<any>) => ({ initialListViews: { collection: collection(listed), view: listed, invalidView: false } });

beforeEach(() => {
  vi.mocked(findTagsByEntityIds).mockResolvedValue(tags);
  vi.mocked(findAllTagsByType).mockResolvedValue([]);
  vi.mocked(listListViews).mockResolvedValue({ views: [], defaultViewId: null, canShare: false });
  vi.mocked(findExistingSavedFilterTagIds).mockResolvedValue({ project: [KEPT] });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/');
});

describe('Projects saved views and tags', () => {
  it('starts both lookups together and waits for the client check before applying the default', async () => {
    const listed = view({ settings: { filters: { clientId: 'deleted-client', tagIds: [KEPT, GONE] } } });
    vi.mocked(listListViews).mockResolvedValue(collection(listed));
    let finishClientLookup!: (obsolete: boolean) => void;
    vi.mocked(isSavedProjectViewClientObsolete).mockReturnValueOnce(new Promise((resolve) => {
      finishClientLookup = resolve;
    }));
    open();

    await waitFor(() => expect(findExistingSavedFilterTagIds).toHaveBeenCalledExactlyOnceWith({ project: [KEPT, GONE] }));
    expect(isSavedProjectViewClientObsolete).toHaveBeenCalledExactlyOnceWith('deleted-client');
    expect(address().has('view')).toBe(false);
    expect(toast).not.toHaveBeenCalled();

    await act(async () => finishClientLookup(true));
    await waitFor(() => expect(address().get('view')).toBe(listed.view_id));
    expect(shown()).toEqual(['Tagged project']);
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it.each(['success', 'failure', 'refusal'] as const)('waits for a delayed tag lookup and handles %s', async (outcome) => {
    vi.mocked(listListViews).mockResolvedValue(collection(view()));
    let resolveLookup!: (found: { project: string[] }) => void;
    let rejectLookup!: (error: Error) => void;
    vi.mocked(findExistingSavedFilterTagIds).mockReturnValue(new Promise((resolve, reject) => {
      resolveLookup = resolve;
      rejectLookup = reject;
    }));
    open();

    await waitFor(() => expect(findExistingSavedFilterTagIds).toHaveBeenCalledExactlyOnceWith({ project: [KEPT, GONE] }));
    expect(shown()).toEqual(['Same text project', 'Tagged project']);
    expect(address().has('view')).toBe(false);
    expect(toast).not.toHaveBeenCalled();

    const logError = vi.spyOn(console, 'error').mockImplementation(() => {});
    await act(async () => {
      if (outcome === 'success') resolveLookup({ project: [KEPT] });
      else if (outcome === 'refusal') resolveLookup({ permissionError: 'Lookup refused' } as never);
      else rejectLookup(new Error('lookup unavailable'));
    });
    await waitFor(() => expect(address().get('view')).toBe(view().view_id));
    // By id: the replacement tag of the same text does not match.
    expect(shown()).toEqual(['Tagged project']);
    expect(toast).toHaveBeenCalledTimes(outcome === 'success' ? 1 : 0);
    expect(updateListView).not.toHaveBeenCalled();
    logError.mockRestore();
  });

  it.each([
    ['their own view', {}],
    ['a shared view they cannot edit', { visibility: 'shared', isOwner: false, canEdit: false }],
  ] as const)('reports a deleted tag of %s that the server opened the list with, once, by its label', async (_name, extra) => {
    const listed = view(extra);
    vi.mocked(listListViews).mockResolvedValue(collection(listed));
    open('', openedByServer(listed));

    await waitFor(() => expect(toast).toHaveBeenCalledExactlyOnceWith(message));
    expect(shown()).toEqual(['Tagged project']);
  });

  it('keeps what a link changed on top of the view with the deleted tag', async () => {
    const listed = view({ settings: { filters: { tagIds: [GONE] } } });
    vi.mocked(listListViews).mockResolvedValue(collection(listed));
    vi.mocked(findExistingSavedFilterTagIds).mockResolvedValue({ project: [] });
    open(`?view=${listed.view_id}&status=all`, openedByServer(listed));

    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(address().get('status')).toBe('all');
    expect(shown()).toEqual(['Same text project', 'Tagged project']);
  });

  it('still filters by tag text from an older link, on the first render', () => {
    vi.mocked(findTagsByEntityIds).mockReturnValue(new Promise(() => {}));
    open('?tags=Urgent%2520work', {
      initialProjectTags: { p2: [assigned('mapping-3', REPLACEMENT, 'p2', 'Urgent work')] },
    });

    expect(shown()).toEqual(['Same text project']);
  });
});
