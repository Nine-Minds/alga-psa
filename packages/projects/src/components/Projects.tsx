'use client'

import React, { useState, useMemo, useEffect, useRef, useCallback } from 'react';
import { parse } from 'date-fns';
import Link from 'next/link';
import dynamic from 'next/dynamic';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { ColumnDefinition } from '@alga-psa/types';
import { IProject, DeletionValidationResult } from '@alga-psa/types';
import { ITag } from '@alga-psa/types';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { clientFilter, contactFilter, selectFilter, userFilter } from '@alga-psa/ui/components/ListFilters';
import ProjectQuickAdd from './ProjectQuickAdd';
import { ProjectClientCell } from './ProjectClientCell';
import { projectTableClientIds } from '../lib/projectClientPresentation';
import { deleteProject, loadProjectListItemsByIds, searchProjectListIds, searchProjectClientsForPicker, isSavedProjectViewClientObsolete, getProjectTableClients } from '../actions/projectActions';
import { findUserById } from '@alga-psa/user-composition/actions';
import { findTagsByEntityIds, findAllTagsByType, findExistingSavedFilterTagIds, isTagActionError } from '@alga-psa/tags/actions';
import { TagManager } from '@alga-psa/tags/components';
import { useListTagPermissions } from '@alga-psa/tags/hooks';
import { DeleteEntityDialog } from '@alga-psa/ui';
import { toast } from 'react-hot-toast';
import { MoreVertical, Pen, Trash2, ExternalLink, ListChecks, Sparkles, X } from 'lucide-react';
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from '@alga-psa/ui/components/DropdownMenu';
import { useDrawer, useClientDrawer } from "@alga-psa/ui";
import { useCapability } from '@alga-psa/ui/hooks/useCapability';
import { useListController } from '@alga-psa/ui/hooks/useListController';
import ProjectDetailsEdit from './ProjectDetailsEdit';
import { handleError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import type { SmartSearchResultsProps } from '@alga-psa/ui/components/SmartSearchResults';
import type { ListViewDroppedReference, ListViewSummary } from '@alga-psa/types';
import type { ProjectSmartSearchRowMetadata, ProjectSmartSearchScope } from '../lib/smartProjectSearch/types';
import { preCheckDeletion } from '@alga-psa/auth/lib/preCheckDeletion';
import { deadlineFilter } from './DeadlineFilter';
import { IContact } from '@alga-psa/types';
import { IUser } from '@shared/interfaces/user.interfaces';
import { getAllUsersBasic, getUserAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions';
import type { ClientPickerOption } from '@alga-psa/ui/components/ClientPicker';
import { ClientPickerSearchProvider } from '@alga-psa/ui/context/ClientPickerSearchContext';
import {
  ListCard,
  ListCardBody,
  ListPage,
  ListPageActions,
  ListPageHeading,
  ListToolbarSurface,
} from '@alga-psa/ui/components/ListToolbar';
import { ApplyTemplateDialog } from './project-templates/ApplyTemplateDialog';
import { useClientIntegration } from '../context/ClientIntegrationContext';
import { useTranslation } from 'react-i18next';
import { useFormatters } from '@alga-psa/ui/lib/i18n/client';
import { ShortcutActiveRegion, usePageCreateShortcut } from '@alga-psa/ui/keyboard-shortcuts';
import {
  keepSavedViewsInAddress,
  LIST_VIEW_URL_PARAM,
  listViewParam,
  type LoadedListViews,
  type ProjectListViewFilters,
} from '@alga-psa/list-views';
import { useListViews, useOpenedListViews } from '@alga-psa/list-views/hooks';
import { useDroppedReferenceToast } from '@alga-psa/list-views/hooks/useDroppedReferenceToast';
import { ListViewMenu } from '@alga-psa/list-views/components';
import {
  collectViewClientIds,
  createProjectListViewAdapter,
  type ProjectListLiveState,
} from '../lib/projectListViewAdapter';
import { invalidateReferenceList } from '@alga-psa/ui/lib/referenceData';
import {
  DEFAULT_PROJECT_VIEW_FILTERS,
  meetsDeadline,
  PROJECT_LIST_ADDRESS,
  PROJECT_LIST_PARAMS,
  projectListValues,
  toProjectViewFilters,
  type ProjectListValues,
} from '../lib/projectListAddress';
import { projectTagsFilter } from './ProjectTagsFilter';
import { compareProjectsByName, projectNameMatchesSearch, ProjectListProjectName } from './ProjectListProjectName';

type AnySmartSearchResultsProps = SmartSearchResultsProps<unknown, Record<string, unknown>, unknown>;

const EnterpriseSmartSearchResults = dynamic(
  () => import('@enterprise/components/smartSearch/SmartSearchResults').then(
    (mod) => mod.SmartSearchResults as unknown as React.ComponentType<AnySmartSearchResultsProps>
  ),
  { ssr: false, loading: () => null }
);

function SmartSearchResults<TScope, TRow extends object, TMetadata>(
  props: SmartSearchResultsProps<TScope, TRow, TMetadata>
) {
  return <EnterpriseSmartSearchResults {...(props as unknown as AnySmartSearchResultsProps)} />;
}

interface ProjectsProps {
  initialProjects: IProject[];
  /** The saved views, and the one the page address or the personal default names. */
  initialListViews?: LoadedListViews<ProjectListViewFilters>;
  initialProjectTags?: Record<string, ITag[]>;
  initialAllUniqueTags?: ITag[];
  /** The host page hides project creation for seat technicians. */
  canCreateProjects?: boolean;
  /** Decided by the page's server component: every smart search gate passed for this caller. */
  smartSearchAvailable?: boolean;
}

const DEFAULT_PROJECT_SORT = { by: 'created_at', direction: 'desc' as const };

const DEFAULT_PROJECT_PAGE_SIZE = 10;

const projectClientSearch = { searchClients: searchProjectClientsForPicker };

export default function Projects(props: ProjectsProps) {
  return (
    <ClientPickerSearchProvider value={projectClientSearch}>
      <ProjectsList {...props} />
    </ClientPickerSearchProvider>
  );
}

function ProjectsList({ initialProjects, initialListViews, initialProjectTags, initialAllUniqueTags, canCreateProjects = true, smartSearchAvailable = false }: ProjectsProps) {
  const { t } = useTranslation(['features/projects', 'common']);
  const [visibleClientIds, setVisibleClientIds] = useState<string[]>([]);
  const [projectClientMetadata, setProjectClientMetadata] = useState<ClientPickerOption[]>([]);
  const handleVisibleProjects = useCallback((rows: IProject[]) => {
    const ids = projectTableClientIds(rows).sort();
    setVisibleClientIds((previous) =>
      previous.length === ids.length && previous.every((id, index) => id === ids[index]) ? previous : ids,
    );
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (visibleClientIds.length > 0) {
      void getProjectTableClients(visibleClientIds).then((clients) => {
        if (!cancelled) setProjectClientMetadata(clients);
      }).catch((error) => {
        if (!cancelled) {
          setProjectClientMetadata([]);
          console.error('[Projects] Failed to load visible client decoration:', error);
        }
      });
    } else {
      setProjectClientMetadata([]);
    }
    return () => { cancelled = true; };
  }, [visibleClientIds]);
  const { t: tCoManaged } = useTranslation('msp/licensing');
  const { enabled: sharedTasksServed } = useCapability('co-managed');
  // toLocaleDateString() with no locale follows the browser, not the app.
  const { formatDate } = useFormatters();
  const projectListT = useCallback((key: string, fallback: string, options?: Record<string, unknown>) =>
    t(`projectList.${key}`, { defaultValue: fallback, ...(options ?? {}) }), [t]);
  const { getAllContacts, getContactByContactNameId, renderQuickAddContact } = useClientIntegration();
  // Pre-fetch tag permissions to prevent individual API calls
  const { permissions: tagPermissions, loading: tagPermissionsLoading } = useListTagPermissions('project');

  const [projects, setProjects] = useState<IProject[]>(initialProjects);
  const [indexedSearchProjectIds, setIndexedSearchProjectIds] = useState<Set<string> | null>(null);

  // Smart search: Jev scores the chip-filtered projects against the typed text.
  // Local state only; it is never mirrored into the URL. `scope` is the
  // candidate set captured when the run started; the current chips may change
  // and only raise the rerun prompt until an explicit rerun replaces it.
  const [smartSearch, setSmartSearch] = useState<{
    active: boolean;
    query: string;
    runToken: number;
    scopeKey: string;
    scope: ProjectSmartSearchScope | null;
  }>({
    active: false,
    query: '',
    runToken: 0,
    scopeKey: '',
    scope: null,
  });

  // Sync state when initialProjects changes (e.g., from router.refresh())
  useEffect(() => {
    setProjects(initialProjects);
  }, [initialProjects]);

  const [showQuickAdd, setShowQuickAdd] = useState(false);
  const openProjectQuickAdd = useCallback(() => {
    if (canCreateProjects) setShowQuickAdd(true);
  }, [canCreateProjects]);
  usePageCreateShortcut(openProjectQuickAdd, { enabled: canCreateProjects });
  const [showApplyTemplate, setShowApplyTemplate] = useState(false);
  const [projectToDelete, setProjectToDelete] = useState<IProject | null>(null);
  const [deleteValidation, setDeleteValidation] = useState<DeletionValidationResult | null>(null);
  const [isDeleteValidating, setIsDeleteValidating] = useState(false);
  const [isDeleteProcessing, setIsDeleteProcessing] = useState(false);
  const { openDrawer, closeDrawer } = useDrawer();
  const clientDrawer = useClientDrawer();

  // Tag-related state. Seeded from server-fetched tags so URL-based tag filters
  // work on the very first render (bookmarked/pasted URLs).
  const projectTagsRef = useRef<Record<string, ITag[]>>(initialProjectTags ?? {});
  const [allUniqueTags, setAllUniqueTags] = useState<ITag[]>(initialAllUniqueTags ?? []);
  const [tagsVersion, setTagsVersion] = useState(0); // Used to force re-render when tags are fetched

  // Picker-internal UI state (not URL-persisted)
  const [isQuickAddContactOpen, setIsQuickAddContactOpen] = useState(false);

  // Data for pickers
  const [contacts, setContacts] = useState<IContact[]>([]);
  const [users, setUsers] = useState<IUser[]>([]);

  const { views: loadedViews, hasFilters: openedWithFilters } = useOpenedListViews(initialListViews, PROJECT_LIST_PARAMS, PROJECT_LIST_ADDRESS);

  // Saved views are checked against only the clients they reference (never the whole
  // client table). Until that lookup has run for the loaded views, every client counts as
  // known, and `ready` holds the hook back from applying one.
  const [knownClientIds, setKnownClientIds] = useState<ReadonlySet<string>>(() =>
    new Set(loadedViews ? collectViewClientIds([...loadedViews.collection.views, ...(loadedViews.view ? [loadedViews.view] : [])]) : []));
  // Tags are checked the same way, but as the ids that are gone: a failed or refused
  // lookup is no evidence of deletion, and drops nothing.
  const [missingTagIds, setMissingTagIds] = useState<ReadonlySet<string>>();
  const [savedViewsChecked, setSavedViewsChecked] = useState(false);
  const [tagEditsVersion, setTagEditsVersion] = useState(0);
  /** The chosen tags without those that are gone, which a view may still name. */
  const existingTags = useCallback((tags: string[]) => (
    missingTagIds ? tags.filter((chosen) => !missingTagIds.has(chosen)) : tags
  ), [missingTagIds]);
  const checkedViewClientIdsRef = useRef<Set<string>>(new Set());

  const projectListViewAdapter = useMemo(() => createProjectListViewAdapter({
    defaultFilters: DEFAULT_PROJECT_VIEW_FILTERS,
    defaultSort: DEFAULT_PROJECT_SORT,
    defaultPageSize: DEFAULT_PROJECT_PAGE_SIZE,
    known: { clientIds: knownClientIds, missingTagIds },
  }), [knownClientIds, missingTagIds]);

  const [openedView] = useState(() => loadedViews?.view && projectListViewAdapter.apply(
    projectListViewAdapter.sanitize(loadedViews.view.settings).settings,
    { filters: DEFAULT_PROJECT_VIEW_FILTERS, sort: DEFAULT_PROJECT_SORT, pageSize: DEFAULT_PROJECT_PAGE_SIZE },
  ));

  // ── The list ──────────────────────────────────────────────────────────────
  // Sorted by name with natural numeric ordering (e.g. "Project 2" before "Project 10").
  const projectsByName = useMemo(() => [...projects].sort(compareProjectsByName), [projects]);

  // Build the workflow-status filter options from the statuses present on the
  // loaded projects, plus convenience groupings (all / open / closed).
  const projectStatusOptions = useMemo(() => {
    const seen = new Map<string, { name: string; isClosed: boolean }>();
    for (const project of projects) {
      if (project.status && project.status_name && !seen.has(project.status)) {
        seen.set(project.status, { name: project.status_name, isClosed: Boolean(project.is_closed) });
      }
    }
    const statusItems = Array.from(seen.entries())
      .sort((a, b) => a[1].name.localeCompare(b[1].name, undefined, { sensitivity: 'base' }))
      .map(([statusId, info]) => ({
        value: statusId,
        label: info.isClosed
          ? projectListT('projectStatusOptions.closedSuffix', '{{name}} (closed)', { name: info.name })
          : info.name,
      }));

    return [
      { value: 'open', label: projectListT('projectStatusOptions.open', 'All open statuses') },
      { value: 'all', label: projectListT('projectStatusOptions.all', 'All statuses') },
      ...statusItems,
    ];
  }, [projects, projectListT]);

  /** The filters without the text. This is the list smart search scores. */
  const matchesFilters = (project: IProject, values: ProjectListValues) => {
    const { status, projectStatus, clientId, contactId, managerId, deadline } = values;
    const tags = existingTags(values.tags);
    const projectTags = projectTagsRef.current[project.project_id || ''] ?? [];
    return (status === 'all' || (status === 'inactive') === Boolean(project.is_inactive))
      // 'open' hides closed statuses (the default, like the tickets dashboard).
      && (projectStatus === 'all' || (projectStatus === 'open' ? project.is_closed !== true : project.status === projectStatus))
      // By definition id; by text for a link from before tags had ids.
      && (tags.length === 0 || projectTags.some((tag) =>
        (tag.definition_tag_id !== undefined && tags.includes(tag.definition_tag_id)) || tags.includes(tag.tag_text)))
      && (!clientId || project.client_id === clientId)
      && (!contactId || project.contact_name_id === contactId)
      && (!managerId || project.assigned_to === managerId)
      && meetsDeadline(project.end_date, deadline);
  };

  const list = useListController({
    id: 'projects',
    search: {
      placeholder: smartSearchAvailable
        ? projectListT('searchSmart', 'Search projects, tasks, and comments… Enter for smart search')
        : projectListT('searchPlaceholder', 'Search projects, tasks, and comments'),
      onEnter: (text) => runSmartSearch(text),
      onEscape: () => list.search?.setDraft(''),
    },
    filters: [
      selectFilter({
        key: 'status',
        name: t('title', 'Projects'),
        options: [
          { value: 'all', label: projectListT('statusOptions.all', 'All projects') },
          { value: 'active', label: projectListT('statusOptions.active', 'Active projects') },
          { value: 'inactive', label: projectListT('statusOptions.inactive', 'Inactive projects') },
        ],
        defaultValue: 'active',
      }),
      selectFilter({
        key: 'projectStatus',
        name: projectListT('columns.status', 'Status'),
        options: projectStatusOptions,
        optionsLoadLater: true,
        defaultValue: 'open',
      }),
      clientFilter({ key: 'clientId', name: projectListT('columns.client', 'Client'), offers: 'all' }),
      contactFilter({
        key: 'contactId',
        name: projectListT('columns.contact', 'Contact'),
        contacts,
        clientKey: 'clientId',
        onAddNew: () => setIsQuickAddContactOpen(true),
      }),
      userFilter({
        key: 'managerId',
        name: projectListT('columns.projectManager', 'Project manager'),
        anyone: projectListT('managerPlaceholder', 'All managers'),
        users,
        getUserAvatarUrlsBatch: getUserAvatarUrlsBatchAction,
      }),
      deadlineFilter({ key: 'deadline', name: projectListT('columns.deadline', 'Deadline'), t }),
      projectTagsFilter({ key: 'tags', name: projectListT('columns.tags', 'Tags'), tags: allUniqueTags }),
    ],
    rows: projectsByName,
    match: (project, { search, values }) => matchesFilters(project, values) && (
      !search
      || projectNameMatchesSearch(project, search)
      || (typeof project.project_id === 'string' && Boolean(indexedSearchProjectIds?.has(project.project_id)))
    ),
    defaultSort: DEFAULT_PROJECT_SORT,
    pageSize: DEFAULT_PROJECT_PAGE_SIZE,
    preset: openedView
      ? { values: projectListValues(openedView.filters), sort: openedView.sort, pageSize: openedView.pageSize }
      : undefined,
    address: { ...PROJECT_LIST_ADDRESS, keep: [LIST_VIEW_URL_PARAM] },
  });
  const { search: searchQuery, values: filterValues } = list.query;

  const [columnSizing, setColumnSizing] = useState<Record<string, number> | undefined>(openedView?.columnSizing);
  const [viewApplyToken, setViewApplyToken] = useState(0);

  const listViewLive = useMemo<ProjectListLiveState>(() => ({
    filters: toProjectViewFilters({ ...list.query.values, tags: existingTags(list.query.values.tags) }, allUniqueTags),
    sort: list.query.sort ?? DEFAULT_PROJECT_SORT,
    pageSize: list.query.pageSize,
    columnSizing,
  }), [list.query, columnSizing, existingTags, allUniqueTags]);

  const toastDropped = useDroppedReferenceToast();

  const listViews = useListViews({
    adapter: projectListViewAdapter,
    live: listViewLive,
    searchText: searchQuery,
    // A view replaces every filter, the search included, and starts at page 1.
    onApply: (next: ProjectListLiveState, { viewId }: { viewId: string | null }) => {
      list.applyView(
        { values: projectListValues(next.filters), sort: next.sort, pageSize: next.pageSize },
        listViewParam(viewId, listViews.defaultViewId ?? loadedViews?.collection.defaultViewId),
      );
      setColumnSizing(next.columnSizing);
      setViewApplyToken((token) => token + 1);
    },
    urlHasExplicitState: openedWithFilters,
    // The list writes the address, `?view=` included, so a view and its filters go there in one step.
    ownsUrl: true,
    ready: savedViewsChecked,
    initial: loadedViews,
    onDropped: (view: ListViewSummary<ProjectListViewFilters>, dropped: ListViewDroppedReference[]) =>
      toastDropped(view.name, dropped, { tags: projectListT('columns.tags', 'Tags') }),
  });
  const savedViews = listViews.views;
  const savedViewsLoading = listViews.isLoading;
  useEffect(() => {
    if (savedViewsLoading) return;
    let cancelled = false;
    void (async () => {
      // A `?view=` link can open a view the list does not include; what it names counts too.
      const opened = [...savedViews, ...(loadedViews?.view ? [loadedViews.view] : [])];
      const referenced = new Set(collectViewClientIds(opened));
      const tagIds = new Set(opened.flatMap((view) => view.settings.filters?.tagIds ?? []));
      const unchecked = Array.from(referenced).filter((id) => !checkedViewClientIdsRef.current.has(id));
      const [clientChecks, existing] = await Promise.all([
        Promise.allSettled(unchecked.map((id) => isSavedProjectViewClientObsolete(id))),
        tagIds.size > 0 ? findExistingSavedFilterTagIds({ project: [...tagIds] }).catch((error) => {
          console.error('[projects] failed to verify saved-view tags', error);
          return undefined;
        }) : undefined,
      ]);
      if (cancelled) return;
      if (unchecked.length > 0) {
        const existingClients = unchecked.filter((_, index) => {
          const check = clientChecks[index];
          return check.status === 'rejected' || check.value !== true;
        });
        unchecked.forEach((id) => checkedViewClientIdsRef.current.add(id));
        setKnownClientIds((previous) => new Set([...Array.from(previous).filter((id) => !unchecked.includes(id)), ...existingClients]));
      }
      const verified = existing && !isTagActionError(existing) && Array.isArray(existing.project)
        ? new Set(existing.project) : undefined;
      setMissingTagIds(verified && new Set([...tagIds].filter((id) => !verified.has(id))));
      setSavedViewsChecked(true);
    })();
    return () => {
      cancelled = true;
    };
  }, [savedViews, savedViewsLoading, loadedViews, tagEditsVersion]);

  const handleTagsChange = (projectId: string, tags: ITag[]) => {
    projectTagsRef.current[projectId] = tags;
    
    setTagsVersion((version) => version + 1);
    setTagEditsVersion((version) => version + 1);
    void refreshTagChoices();
  };

  // Fetch project-specific tags when projects change
  useEffect(() => {
    const fetchTags = async () => {
      if (projects.length === 0) return;
      
      try {
        const projectIds = projects.map(project => project.project_id).filter((id): id is string => id !== undefined);
        
        // Only fetch project-specific tags, not all tags again
        const projectTags = await findTagsByEntityIds(projectIds, 'project');
        if (isTagActionError(projectTags)) {
          console.error('Error fetching tags:', projectTags);
          return;
        }

        const newProjectTags: Record<string, ITag[]> = {};
        projectTags.forEach(tag => {
          if (!newProjectTags[tag.tagged_id]) {
            newProjectTags[tag.tagged_id] = [];
          }
          newProjectTags[tag.tagged_id].push(tag);
        });

        projectTagsRef.current = newProjectTags;
        // Force re-render to show fetched tags
        setTagsVersion(v => v + 1);
      } catch (error) {
        console.error('Error fetching tags:', error);
      }
    };
    fetchTags();
  }, [projects]);

  const tagChoicesRequest = useRef(0);
  const refreshTagChoices = useCallback(async () => {
    const request = ++tagChoicesRequest.current;
    try {
      const allTags = await findAllTagsByType('project');
      if (isTagActionError(allTags)) {
        console.error('Error fetching all tags:', allTags);
      } else if (request === tagChoicesRequest.current) {
        setAllUniqueTags(allTags);
      }
    } catch (error) {
      console.error('Error fetching all tags:', error);
    }
  }, []);
  useEffect(() => {
    void refreshTagChoices();
    return () => { tagChoicesRequest.current += 1; };
  }, [refreshTagChoices]);

  // Fetch contacts and users
  useEffect(() => {
    const fetchData = async () => {
      try {
        const [contactsData, usersData] = await Promise.all([
          getAllContacts('all'),
          getAllUsersBasic(true)
        ]);
        setContacts(contactsData || []);
        setUsers(usersData || []);
      } catch (error) {
        console.error('Error fetching contacts and users:', error);
      }
    };
    fetchData();
  }, []);

  useEffect(() => {
    const query = searchQuery.trim();
    if (!query) {
      setIndexedSearchProjectIds(null);
      return;
    }
    if (smartSearch.active) {
      // The typed text is the Jev query while smart mode is on, not a keyword filter.
      return;
    }

    setIndexedSearchProjectIds(null);
    let isCancelled = false;
    const timeout = setTimeout(() => {
      searchProjectListIds(query)
        .then((projectIds) => {
          if (!isCancelled) {
            setIndexedSearchProjectIds(new Set(projectIds));
          }
        })
        .catch((error) => {
          console.error('Error searching projects:', error);
          if (!isCancelled) {
            setIndexedSearchProjectIds(new Set());
          }
        });
    }, 300);

    return () => {
      isCancelled = true;
      clearTimeout(timeout);
    };
  }, [searchQuery, smartSearch.active]);

  const chipFilteredProjects = useMemo(
    () => projectsByName.filter((project) => matchesFilters(project, filterValues)),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- tagsVersion tracks projectTagsRef mutations
    [projectsByName, filterValues, tagsVersion, existingTags],
  );

  // Smart search scores the chip-filtered set; the typed text is the Jev query, not a filter.
  const smartSearchScope = useMemo(
    (): ProjectSmartSearchScope => ({ projectIds: chipFilteredProjects.map((project) => project.project_id) }),
    [chipFilteredProjects]
  );
  const smartSearchScopeKey = useMemo(() => smartSearchScope.projectIds.join(','), [smartSearchScope]);
  const smartSearchScopeStale = smartSearch.active && smartSearch.scopeKey !== smartSearchScopeKey;

  const runSmartSearch: (rawQuery: string) => void = useCallback((rawQuery) => {
    const query = rawQuery.trim();
    if (!smartSearchAvailable || query.length === 0) {
      return;
    }
    setSmartSearch((prev) => ({
      active: true,
      query,
      runToken: prev.runToken + 1,
      scopeKey: smartSearchScopeKey,
      scope: smartSearchScope,
    }));
  }, [smartSearchAvailable, smartSearchScope, smartSearchScopeKey]);

  const rerunSmartSearch = useCallback(() => {
    setSmartSearch((prev) => ({
      ...prev,
      runToken: prev.runToken + 1,
      scopeKey: smartSearchScopeKey,
      scope: smartSearchScope,
    }));
  }, [smartSearchScope, smartSearchScopeKey]);

  const exitSmartSearch = useCallback(() => {
    setSmartSearch((prev) => (prev.active ? { ...prev, active: false } : prev));
  }, []);

  // Rows streamed by smart search carry their tags; fold them into the store
  // the table's tag column reads from.
  const handleSmartSearchRowMetadata = useCallback((metadata: ProjectSmartSearchRowMetadata) => {
    projectTagsRef.current = { ...projectTagsRef.current, ...metadata.projectTags };
    setTagsVersion((v) => v + 1);
  }, []);

  const hydrateSmartSearchRows = useCallback(async (_scope: ProjectSmartSearchScope, ids: string[]) => {
    const result = await loadProjectListItemsByIds(ids);
    if (isActionPermissionError(result)) {
      return result;
    }
    return { rows: result.projects, metadata: result.metadata };
  }, []);
  const smartSearchRowId = useCallback((project: IProject) => project.project_id, []);

  // Clearing the box (or Escape, or Reset) leaves smart mode and restores the keyword list.
  useEffect(() => {
    if (smartSearch.active && !searchQuery) {
      exitSmartSearch();
    }
  }, [smartSearch.active, searchQuery, exitSmartSearch]);

  const handleEditProject = (project: IProject) => {
    openDrawer(
      <ProjectDetailsEdit
        initialProject={project}
        onSave={(updatedProject) => {
          setProjects(prevProjects =>
            prevProjects.map((p): IProject =>
              p.project_id === updatedProject.project_id ? updatedProject : p
            )
          );
          closeDrawer();
        }}
        onCancel={() => {
          closeDrawer();
        }}
      />
    );
  };

  const resetDeleteState = () => {
    setProjectToDelete(null);
    setDeleteValidation(null);
    setIsDeleteValidating(false);
    setIsDeleteProcessing(false);
  };

  const runDeleteValidation = useCallback(async (projectId: string) => {
    setIsDeleteValidating(true);
    try {
      const result = await preCheckDeletion('project', projectId);
      setDeleteValidation(result);
    } catch (error) {
      console.error('Failed to validate project deletion:', error);
      setDeleteValidation({
        canDelete: false,
        code: 'VALIDATION_FAILED',
        message: projectListT('deleteValidationFailed', 'Failed to validate deletion. Please try again.'),
        dependencies: [],
        alternatives: []
      });
    } finally {
      setIsDeleteValidating(false);
    }
  }, [projectListT]);

  const handleDelete = async (project: IProject) => {
    setProjectToDelete(project);
    void runDeleteValidation(project.project_id);
  };

  const confirmDelete = async () => {
    if (!projectToDelete) return;

    try {
      setIsDeleteProcessing(true);
      const result = await deleteProject(projectToDelete.project_id);

      if (isActionPermissionError(result)) {
        handleError(result.permissionError);
        return;
      }

      if (!result.success) {
        setDeleteValidation(result);
        return;
      }

      invalidateReferenceList('projectsWithPhases');
      setProjects(projects.filter(p => p.project_id !== projectToDelete.project_id));
      toast.success(projectListT('deletedSuccess', 'Project deleted successfully'));
      resetDeleteState();
    } catch (error) {
      console.error('Error deleting project:', error);
      setDeleteValidation({
        canDelete: false,
        code: 'VALIDATION_FAILED',
        message: projectListT('deleteFailed', 'Failed to delete project.'),
        dependencies: [],
        alternatives: []
      });
    } finally {
      setIsDeleteProcessing(false);
    }
  };

  const formatDisplayDate = (value: unknown): string => {
    if (value == null) return projectListT('notAvailable', 'N/A');

    const resolveDatePart = (): string | null => {
      if (typeof value === 'string') {
        const match = value.match(/^(\d{4}-\d{2}-\d{2})/);
        if (match) return match[1];

        const date = new Date(value);
        return isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
      }

      const date = value instanceof Date ? value : new Date(value as any);
      return isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
    };

    const datePart = resolveDatePart();
    if (!datePart) return projectListT('notAvailable', 'N/A');

    // Use a date-only value to keep SSR and client rendering consistent regardless of timezone.
    const date = parse(datePart, 'yyyy-MM-dd', new Date());
    return isNaN(date.getTime()) ? projectListT('notAvailable', 'N/A') : formatDate(date, { dateStyle: 'medium' });
  };

  const columns: ColumnDefinition<IProject>[] = [
    {
      title: projectListT('columns.number', 'Number'),
      dataIndex: 'project_number',
      keep: 5,
      kind: 'identifier',
      render: (text: string, record: IProject) => {
        return record.project_id
          ? <Link href={list.recordHref(`/msp/projects/${record.project_id}`)} className="text-blue-600 hover:text-blue-800">{text || projectListT('notAvailable', 'N/A')}</Link>
          : <span>{text || projectListT('notAvailable', 'N/A')}</span>;
      },
    },
    {
      title: projectListT('columns.projectName', 'Project name'),
      dataIndex: 'project_name',
      keep: 'always',
      kind: 'name',
      render: (_text: string, record: IProject) => <ProjectListProjectName project={record} recordHref={list.recordHref} fallback={projectListT('projectNameRedacted', 'Project name hidden')} />,
    },
    {
      title: projectListT('columns.client', 'Client'),
      dataIndex: 'client_id',
      keep: 1,
      kind: 'person',
      render: (_value, record) => <ProjectClientCell
        project={record}
        clients={projectClientMetadata}
        onOpenClient={clientDrawer
          ? (clientId, projectId) => clientDrawer.openClientDrawer(clientId, { projectId })
          : undefined}
      />
    },
    {
      title: projectListT('columns.contact', 'Contact'),
      dataIndex: 'contact_name',
      keep: 7,
      kind: 'person',
      render: (name: string | null) => name || projectListT('noContact', 'No contact'),
    },
    {
      title: projectListT('columns.status', 'Status'),
      dataIndex: 'status_name',
      keep: 2,
      kind: 'status',
      render: (_: string | null, record: IProject) => (
        <div className="truncate px-2.5 py-0.5 text-sm text-gray-800">
          {record.status_name || projectListT('statusUnknown', 'Unknown')}
        </div>
      ),
    },
    {
      title: projectListT('columns.deadline', 'Deadline'),
      dataIndex: 'end_date',
      keep: 3,
      kind: 'date',
      render: (value: unknown) => formatDisplayDate(value),
    },
    {
      title: projectListT('columns.created', 'Created'),
      dataIndex: 'created_at',
      keep: 8,
      kind: 'date',
      render: (value: unknown) => formatDisplayDate(value),
    },
    {
      title: projectListT('columns.projectManager', 'Project manager'),
      dataIndex: 'assigned_to',
      keep: 4,
      kind: 'person',
      render: (userId: string | null, record: IProject) => {
        if (!userId) return projectListT('unassigned', 'Unassigned');
        const user = record.assigned_user;
        return user ? `${user.first_name} ${user.last_name}` : projectListT('unassigned', 'Unassigned');
      }
    },
    {
      title: projectListT('columns.tags', 'Tags'),
      dataIndex: 'tags',
      keep: 6,
      kind: 'tags',
      render: (value: string, record: IProject) => {
        if (!record.project_id) return null;
        
        return (
          <TagManager
            entityId={record.project_id}
            entityType="project"
            permissions={tagPermissions}
            initialTags={projectTagsRef.current[record.project_id] || []}
            onTagsChange={(tags) => handleTagsChange(record.project_id!, tags)}
          />
        );
      },
    },
    {
      title: projectListT('columns.actions', 'Actions'),
      dataIndex: 'actions',
      kind: 'actions',
      render: (_: unknown, record: IProject) => (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              id={`project-actions-${record.project_id}`}
              variant="ghost"
              size="sm"
              className="h-control w-control p-0"
              onClick={(e) => e.stopPropagation()}
            >
              <span className="sr-only">{projectListT('openMenu', 'Open menu')}</span>
              <MoreVertical className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              className="cursor-pointer"
              onSelect={(e) => {
                e.stopPropagation();
                handleEditProject(record);
              }}
            >
              <Pen size={14} className="mr-2" />
              {t('common:actions.edit', 'Edit')}
            </DropdownMenuItem>
            <DropdownMenuItem
              className="cursor-pointer text-destructive focus:text-destructive"
              onSelect={(e) => {
                e.stopPropagation();
                handleDelete(record);
              }}
            >
              <Trash2 size={14} className="mr-2" />
              {t('common:actions.delete', 'Delete')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ),
    },
  ];

  const handleProjectAdded = async (newProject: IProject) => {
    try {
      // Store tags for the new project if provided
      if (newProject.project_id && newProject.tags && newProject.tags.length > 0) {
        projectTagsRef.current[newProject.project_id] = newProject.tags;

        void refreshTagChoices();
      }

      // A creator whose rules hide the new project gets no row back to list.
      if (!newProject.project_id) return;

      // Create a new object with additional properties
      const projectWithDetails: IProject = {
        ...newProject,
        contact_name: newProject.contact_name || null,
        assigned_user: null
      };

      // Fetch contact details if contact_name_id exists
      if (newProject.contact_name_id) {
        const contact = await getContactByContactNameId(newProject.contact_name_id);
        projectWithDetails.contact_name = contact?.full_name || null;
      }

      // Fetch user details if assigned_to exists
      if (newProject.assigned_to) {
        const user = await findUserById(newProject.assigned_to);
        projectWithDetails.assigned_user = user || null;
      }

      // Update state with the complete project data
      setProjects(prevProjects => [...prevProjects, projectWithDetails]);
    } catch (error) {
      console.error('Error fetching additional project details:', error);
      // Add project with basic details if there's an error
      setProjects(prevProjects => [...prevProjects, newProject]);
    }
  };

  return (
    <ListPage>
      <ListPageHeading
        title={t('title', 'Projects')}
        actions={(canCreateProjects || sharedTasksServed) && (
          <ListPageActions
            id="projects-page"
            secondary={[
              ...(sharedTasksServed ? [{
                id: 'co-managed-shared-tasks-link',
                icon: ListChecks,
                label: tCoManaged('coManaged.sharedTasks.link', { defaultValue: 'Shared tasks' }),
                href: '/msp/co-management/tasks',
              }] : []),
              ...(canCreateProjects ? [{
                id: 'create-from-template-button',
                create: true as const,
                label: projectListT('createFromTemplate', 'New from template'),
                onSelect: () => setShowApplyTemplate(true),
              }] : []),
            ]}
            primary={canCreateProjects && (
              <CreateButton id='add-project-button' onClick={openProjectQuickAdd} label={projectListT('addProject', 'New project')} />
            )}
          />
        )}
      />

      <ListCard>
      <ListToolbarSurface>
        <ListFilterToolbar
          controller={list}
          afterSearch={(
            <div className="flex items-center gap-toolbar">
              {list.search?.draft && (
                <Button
                  id="projects-search-clear"
                  variant="ghost"
                  size="sm"
                  aria-label={t('common:actions.clearSearch', 'Clear search')}
                  onClick={() => list.search?.setDraft('')}
                >
                  <X className="h-4 w-4" />
                </Button>
              )}
              {smartSearchAvailable && <Button
              id="projects-smart-search-run"
              variant={smartSearch.active ? 'soft' : 'outline'}
              onClick={() => runSmartSearch(list.search?.draft ?? '')}
              disabled={(list.search?.draft ?? '').trim().length === 0}
              title={t('smartSearch.runTitle', 'Score the filtered projects against this query')}
              className="shrink-0 flex items-center gap-1"
            >
              <Sparkles className="h-4 w-4" />
              {t('smartSearch.run', 'Smart search')}
              </Button>}
            </div>
          )}
          end={<ListViewMenu id="projects-view-picker" controller={keepSavedViewsInAddress(listViews, list)} />}
        />
      </ListToolbarSurface>

      <ListCardBody>
        <ShortcutActiveRegion id="projects-shortcut-region" className="outline-none">
          {smartSearch.active ? (
            <SmartSearchResults<ProjectSmartSearchScope, IProject, ProjectSmartSearchRowMetadata>
              id="projects"
              entity="project"
              i18nNamespace="features/projects"
              scope={smartSearch.scope ?? smartSearchScope}
              query={smartSearch.query}
              runToken={smartSearch.runToken}
              scopeStale={smartSearchScopeStale}
              onRerun={rerunSmartSearch}
              columns={columns}
              relevanceColumnIndex={1}
              rowId={smartSearchRowId}
              hydrateRows={hydrateSmartSearchRows}
              onVisibleRowsChange={handleVisibleProjects}
              onRowMetadata={handleSmartSearchRowMetadata}
              onExit={exitSmartSearch}
            />
          ) : (
            <DataTable
              key={viewApplyToken}
              id="projects-table"
              {...list.table}
              onVisibleRowsChange={handleVisibleProjects}
              columns={columns}
              cellsLoading={tagPermissionsLoading}
              pagination={true}
              columnSizing={columnSizing}
              onColumnSizingChange={setColumnSizing}
            />
          )}
        </ShortcutActiveRegion>
      </ListCardBody>
      </ListCard>

      {renderQuickAddContact({
        isOpen: isQuickAddContactOpen,
        onClose: () => setIsQuickAddContactOpen(false),
        onContactAdded: (newContact) => {
          setContacts((previous) => [
            ...previous.filter((contact) => contact.contact_name_id !== newContact.contact_name_id),
            newContact,
          ]);
          list.setFilter('contactId', newContact.contact_name_id);
          setIsQuickAddContactOpen(false);
        },
        selectedClientId: filterValues.clientId || undefined,
      })}

      {canCreateProjects && showQuickAdd && (
        <ProjectQuickAdd
          onClose={() => setShowQuickAdd(false)}
          onProjectAdded={handleProjectAdded}
        />
      )}

      {canCreateProjects && showApplyTemplate && (
        <ApplyTemplateDialog
          open={showApplyTemplate}
          onClose={() => setShowApplyTemplate(false)}
          onSuccess={(projectId) => {
            setShowApplyTemplate(false);
            // Refresh the page or add the new project to the list
            window.location.reload();
          }}
        />
      )}

      <DeleteEntityDialog
        id="delete-project-confirmation"
        isOpen={!!projectToDelete}
        onClose={resetDeleteState}
        onConfirmDelete={confirmDelete}
        entityName={projectToDelete?.project_name || projectListT('thisProject', 'this project')}
        validationResult={deleteValidation}
        isValidating={isDeleteValidating}
        isDeleting={isDeleteProcessing}
      />

    </ListPage>
  );
}
