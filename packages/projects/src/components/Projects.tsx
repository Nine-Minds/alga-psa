'use client'

import React, { useState, useMemo, useEffect, useRef, useCallback } from 'react';
import { parse } from 'date-fns';
import Link from 'next/link';
import dynamic from 'next/dynamic';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import ClientNameCell from '@alga-psa/ui/components/ClientNameCell';
import { ColumnDefinition } from '@alga-psa/types';
import { IProject, IClient, DeletionValidationResult } from '@alga-psa/types';
import { ITag } from '@alga-psa/types';
import { Button } from '@alga-psa/ui/components/Button';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import ProjectQuickAdd from './ProjectQuickAdd';
import { deleteProject, loadProjectListItemsByIds, searchProjectListIds } from '../actions/projectActions';
import { findUserById } from '@alga-psa/user-composition/actions';
import { findTagsByEntityIds, findAllTagsByType, findExistingSavedFilterTagIds, isTagActionError } from '@alga-psa/tags/actions';
import { TagFilter } from '@alga-psa/ui/components';
import { TagManager } from '@alga-psa/tags/components';
import { useTagPermissions } from '@alga-psa/tags/hooks';
import { DeleteEntityDialog } from '@alga-psa/ui';
import { toast } from 'react-hot-toast';
import { MoreVertical, Pen, Trash2, XCircle, ExternalLink, FileText, Sparkles } from 'lucide-react';
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from '@alga-psa/ui/components/DropdownMenu';
import { useDrawer, useClientDrawer } from "@alga-psa/ui";
import ProjectDetailsEdit from './ProjectDetailsEdit';
import { SearchInput } from '@alga-psa/ui/components/SearchInput';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import { ContactPicker } from '@alga-psa/ui/components/ContactPicker';
import UserPicker from '@alga-psa/ui/components/UserPicker';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { handleError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import type { SmartSearchResultsProps } from '@alga-psa/ui/components/SmartSearchResults';
import type { ListViewSummary } from '@alga-psa/types';
import type { ProjectSmartSearchRowMetadata, ProjectSmartSearchScope } from '../lib/smartProjectSearch/types';
import { preCheckDeletion } from '@alga-psa/auth/lib/preCheckDeletion';
import { DeadlineFilter, DeadlineFilterValue } from './DeadlineFilter';
import { IContact } from '@alga-psa/types';
import { IUser } from '@shared/interfaces/user.interfaces';
import { getAllUsersBasic, getUserAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions';
import Drawer from '@alga-psa/ui/components/Drawer';
import { PageHeader } from '@alga-psa/ui/components/PageHeader';
import { ApplyTemplateDialog } from './project-templates/ApplyTemplateDialog';
import { useClientIntegration } from '../context/ClientIntegrationContext';
import { useTranslation } from 'react-i18next';
import { useFormatters } from '@alga-psa/ui/lib/i18n/client';
import { ShortcutActiveRegion, usePageCreateShortcut } from '@alga-psa/ui/keyboard-shortcuts';
import { LIST_VIEW_URL_PARAM, type ProjectListViewFilters } from '@alga-psa/list-views';
import { useListViews } from '@alga-psa/list-views/hooks';
import { getListView } from '@alga-psa/list-views/actions';
import { ListViewPicker } from '@alga-psa/list-views/components';
import {
  collectViewClientIds,
  createProjectListViewAdapter,
  pickProjectViewFilters,
  resolveKnownClientIds,
  type ProjectListLiveState,
} from '../lib/projectListViewAdapter';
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

export interface ProjectListFilters {
  searchQuery?: string;
  status?: 'all' | 'active' | 'inactive';
  /**
   * Filter by the project's workflow status (the `statuses` row referenced by
   * `projects.status`). Accepts the convenience values 'all' | 'open' | 'closed'
   * ('open' hides statuses whose `is_closed` flag is true) or a specific status id.
   */
  projectStatus?: string;
  clientId?: string;
  contactId?: string;
  managerId?: string;
  /** Legacy text filters from bookmarks. Named views only store tagIds. */
  tags?: string[];
  tagIds?: string[];
  deadlineType?: 'before' | 'after' | 'on' | 'between';
  deadlineDate?: string; // ISO date string
  deadlineEndDate?: string; // ISO date string for 'between'
  page?: number;
  pageSize?: number;
}

function buildURLFromFilters(filters: ProjectListFilters): string {
  const params = new URLSearchParams();

  if (filters.searchQuery) params.set('searchQuery', filters.searchQuery);
  if (filters.status && filters.status !== 'active') params.set('status', filters.status);
  if (filters.projectStatus && filters.projectStatus !== 'open') params.set('projectStatus', filters.projectStatus);
  if (filters.clientId) params.set('clientId', filters.clientId);
  if (filters.contactId) params.set('contactId', filters.contactId);
  if (filters.managerId) params.set('managerId', filters.managerId);
  if (filters.tagIds?.length) params.set('tagIds', filters.tagIds.join(','));
  if (filters.tags && filters.tags.length > 0) {
    const encodedTags = filters.tags.map(tag => encodeURIComponent(String(tag)));
    params.set('tags', encodedTags.join(','));
  }
  if (filters.deadlineType) {
    params.set('deadlineType', filters.deadlineType);
    if (filters.deadlineDate) params.set('deadlineDate', filters.deadlineDate);
    if (filters.deadlineEndDate) params.set('deadlineEndDate', filters.deadlineEndDate);
  }
  if (filters.page && filters.page !== 1) params.set('page', String(filters.page));
  if (filters.pageSize && filters.pageSize !== 10) params.set('pageSize', String(filters.pageSize));

  return params.toString() ? `/msp/projects?${params.toString()}` : '/msp/projects';
}

function parseFiltersFromSearch(search: string): ProjectListFilters {
  const params = new URLSearchParams(search);
  const filters: ProjectListFilters = {};

  const searchQuery = params.get('searchQuery');
  if (searchQuery) filters.searchQuery = searchQuery;

  const status = params.get('status');
  if (status === 'all' || status === 'active' || status === 'inactive') {
    filters.status = status;
  }

  const projectStatus = params.get('projectStatus');
  if (projectStatus) filters.projectStatus = projectStatus;

  const clientId = params.get('clientId');
  if (clientId) filters.clientId = clientId;

  const contactId = params.get('contactId');
  if (contactId) filters.contactId = contactId;

  const managerId = params.get('managerId');
  if (managerId) filters.managerId = managerId;

  const tagIds = params.get('tagIds')?.split(',').filter(Boolean);
  if (tagIds?.length) filters.tagIds = tagIds;

  const tagsRaw = params.get('tags');
  if (tagsRaw) {
    const decoded = tagsRaw
      .split(',')
      .map(tag => decodeURIComponent(tag).trim())
      .filter(tag => tag.length > 0);
    if (decoded.length > 0) filters.tags = decoded;
  }

  const deadlineType = params.get('deadlineType');
  if (deadlineType === 'before' || deadlineType === 'after' || deadlineType === 'on' || deadlineType === 'between') {
    filters.deadlineType = deadlineType;
    const deadlineDate = params.get('deadlineDate');
    if (deadlineDate) filters.deadlineDate = deadlineDate;
    const deadlineEndDate = params.get('deadlineEndDate');
    if (deadlineEndDate) filters.deadlineEndDate = deadlineEndDate;
  }

  const page = Number.parseInt(params.get('page') || '', 10);
  if (Number.isFinite(page) && page > 0) filters.page = page;

  const pageSize = Number.parseInt(params.get('pageSize') || '', 10);
  if (Number.isFinite(pageSize) && pageSize > 0) filters.pageSize = pageSize;

  return filters;
}

interface ProjectsProps {
  initialProjects: IProject[];
  initialFilters?: Partial<ProjectListFilters>;
  initialProjectTags?: Record<string, ITag[]>;
  initialAllUniqueTags?: ITag[];
  /** The host page hides project creation for seat technicians. */
  canCreateProjects?: boolean;
  /** Decided by the page's server component: every smart search gate passed for this caller. */
  smartSearchAvailable?: boolean;
}

/** URL params that state the list's filters; their presence suppresses the personal default view. */
const PROJECT_FILTER_URL_PARAMS = [
  'searchQuery', 'status', 'projectStatus', 'clientId', 'contactId', 'managerId', 'tags', 'tagIds', 'deadlineType',
] as const;

const DEFAULT_PROJECT_SORT = { by: 'created_at', direction: 'desc' as const };

export const DEFAULT_PROJECT_FILTERS: ProjectListFilters = {
  status: 'active',
  // Hide closed statuses by default, matching the tickets dashboard.
  projectStatus: 'open',
  page: 1,
  pageSize: 10,
};

export default function Projects({ initialProjects, initialFilters, initialProjectTags, initialAllUniqueTags, canCreateProjects = true, smartSearchAvailable = false }: ProjectsProps) {
  const { t } = useTranslation(['features/projects', 'common']);
  // toLocaleDateString() with no locale follows the browser, not the app.
  const { formatDate } = useFormatters();
  const projectListT = useCallback((key: string, fallback: string, options?: Record<string, unknown>) =>
    t(`projectList.${key}`, { defaultValue: fallback, ...(options ?? {}) }), [t]);
  const { getAllContacts, getContactByContactNameId, getClientById, getExistingClientIds, renderQuickAddContact, renderClientDetails } = useClientIntegration();
  // Pre-fetch tag permissions to prevent individual API calls
  useTagPermissions(['project']);

  // Unified filter state
  const [activeFilters, setActiveFilters] = useState<ProjectListFilters>(() => ({
    ...DEFAULT_PROJECT_FILTERS,
    ...initialFilters,
  }));
  const activeFiltersRef = useRef(activeFilters);
  activeFiltersRef.current = activeFilters;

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
  const [clientFilterState, setClientFilterState] = useState<'all' | 'active' | 'inactive'>('all');
  const [clientClientTypeFilter, setClientClientTypeFilter] = useState<'all' | 'company' | 'individual'>('all');

  // Data for pickers
  const [contacts, setContacts] = useState<IContact[]>([]);
  const [users, setUsers] = useState<IUser[]>([]);

  // Quick View state
  const [quickViewClient, setQuickViewClient] = useState<IClient | null>(null);
  const [isQuickViewOpen, setIsQuickViewOpen] = useState(false);

  // Ref to track last applied URL search string (prevents duplicate updates)
  const lastAppliedSearchRef = useRef<string>('');
  const isSyncingFromHistoryRef = useRef(false);
  const filterUpdateTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Derive DeadlineFilterValue from activeFilters for the DeadlineFilter component
  const deadlineFilterValue = useMemo((): DeadlineFilterValue | undefined => {
    if (!activeFilters.deadlineType) return undefined;
    const result: DeadlineFilterValue = { type: activeFilters.deadlineType };
    if (activeFilters.deadlineDate) result.date = new Date(activeFilters.deadlineDate);
    if (activeFilters.deadlineEndDate) result.endDate = new Date(activeFilters.deadlineEndDate);
    return result;
  }, [activeFilters.deadlineType, activeFilters.deadlineDate, activeFilters.deadlineEndDate]);

  // Sync filter state to URL
  const updateURLWithFilters = useCallback((filters: ProjectListFilters, namedViewId?: string | null) => {
    let newURL = buildURLFromFilters(filters);
    // Keep naming the applied view while its filters are refined. An apply
    // passes the view it just put on screen (or null for "Default view") so the
    // filters and the view are one history write; a plain edit passes nothing
    // and reads the live view back out of the address bar.
    const activeNamedView = namedViewId === undefined
      ? new URLSearchParams(window.location.search).get(LIST_VIEW_URL_PARAM)
      : namedViewId;
    if (activeNamedView) {
      newURL += `${newURL.includes('?') ? '&' : '?'}${LIST_VIEW_URL_PARAM}=${encodeURIComponent(activeNamedView)}`;
    }
    const newSearch = newURL.includes('?') ? newURL.slice(newURL.indexOf('?')) : '';
    window.history.replaceState(null, '', newURL);
    lastAppliedSearchRef.current = newSearch;
  }, []);

  // Unified filter change handler — accepts partial updates, merges with current state
  const handleFilterChange = useCallback((update: Partial<ProjectListFilters>) => {
    // Skip no-op updates
    const updateKeys = Object.keys(update) as (keyof ProjectListFilters)[];
    const hasRealChange = updateKeys.some((key) => {
      const newVal = update[key];
      const oldVal = activeFiltersRef.current[key];
      if (Array.isArray(newVal) && Array.isArray(oldVal)) {
        return newVal.length !== oldVal.length || newVal.some((v, i) => v !== (oldVal as unknown[])[i]);
      }
      return newVal !== oldVal;
    });
    if (!hasRealChange) return;

    // Reset page to 1 when any non-pagination filter changes
    const isPaginationOnly = updateKeys.every(k => k === 'page' || k === 'pageSize');

    const mergedFilters: ProjectListFilters = {
      ...activeFiltersRef.current,
      ...update,
      ...(isPaginationOnly ? {} : { page: 1 }),
    };

    setActiveFilters(mergedFilters);
    activeFiltersRef.current = mergedFilters;

    // Debounce URL update (handles rapid typing in search)
    if (filterUpdateTimeoutRef.current) {
      clearTimeout(filterUpdateTimeoutRef.current);
    }
    filterUpdateTimeoutRef.current = setTimeout(() => {
      filterUpdateTimeoutRef.current = null;
      updateURLWithFilters(mergedFilters);
    }, 300);
  }, [updateURLWithFilters]);

  // Sync from URL on browser back/forward navigation
  const syncFromUrl = useCallback((search: string) => {
    const normalizedSearch = search || '';
    if (normalizedSearch === lastAppliedSearchRef.current || isSyncingFromHistoryRef.current) {
      return;
    }

    isSyncingFromHistoryRef.current = true;
    try {
      const parsed = parseFiltersFromSearch(normalizedSearch);
      const restoredFilters: ProjectListFilters = {
        ...DEFAULT_PROJECT_FILTERS,
        ...parsed,
      };
      setActiveFilters(restoredFilters);
      activeFiltersRef.current = restoredFilters;
      lastAppliedSearchRef.current = normalizedSearch;
    } finally {
      isSyncingFromHistoryRef.current = false;
    }
  }, []);

  // Listen for popstate (back/forward) and pageshow (bfcache restore) events
  useEffect(() => {
    if (typeof window === 'undefined') return;

    // On mount, sync from URL if it has search params.
    // This handles the case where Next.js restores a cached page on back navigation
    // but the URL still has filter params from replaceState.
    const currentSearch = window.location.search;
    if (currentSearch) {
      syncFromUrl(currentSearch);
    } else {
      lastAppliedSearchRef.current = currentSearch;
    }

    const handlePopState = () => {
      syncFromUrl(window.location.search);
    };
    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        lastAppliedSearchRef.current = '__pageshow__';
        syncFromUrl(window.location.search);
      }
    };

    window.addEventListener('popstate', handlePopState);
    window.addEventListener('pageshow', handlePageShow);
    return () => {
      window.removeEventListener('popstate', handlePopState);
      window.removeEventListener('pageshow', handlePageShow);
      if (filterUpdateTimeoutRef.current) {
        clearTimeout(filterUpdateTimeoutRef.current);
      }
    };
  }, [syncFromUrl]);

  // ── Named list views ──────────────────────────────────────────────────────
  // The table sorts client-side; its sort and widths are tracked here only so a
  // view can capture them, and handed back (remounting the table) on apply.
  const [tableSort, setTableSort] = useState<{ by: string; direction: 'asc' | 'desc' }>(DEFAULT_PROJECT_SORT);
  const [columnSizing, setColumnSizing] = useState<Record<string, number> | undefined>(undefined);
  const [viewApplyToken, setViewApplyToken] = useState(0);
  const entryUrlHasFilters = useRef(
    typeof window !== 'undefined'
      && PROJECT_FILTER_URL_PARAMS.some((param) => new URLSearchParams(window.location.search).has(param))
  );

  const selectedTagIds = useMemo(() => activeFilters.tagIds ?? allUniqueTags
    .filter((tag) => activeFilters.tags?.includes(tag.tag_text))
    .map((tag) => tag.tag_id), [activeFilters.tagIds, activeFilters.tags, allUniqueTags]);
  const selectedTagTexts = allUniqueTags.filter((tag) => selectedTagIds.includes(tag.tag_id)).map((tag) => tag.tag_text);
  const hasTagFilter = Boolean(activeFilters.tagIds?.length || activeFilters.tags?.length);

  const listViewLive = useMemo<ProjectListLiveState>(() => ({
    filters: pickProjectViewFilters({ ...activeFilters, tagIds: selectedTagIds }),
    sort: tableSort,
    pageSize: activeFilters.pageSize ?? DEFAULT_PROJECT_FILTERS.pageSize ?? 10,
    columnSizing,
  }), [activeFilters, selectedTagIds, tableSort, columnSizing]);

  // Validate only references used by saved views. An unavailable tag lookup
  // leaves the missing-id set undefined, even if the tag picker has loaded.
  const [knownClientIds, setKnownClientIds] = useState<ReadonlySet<string>>();
  const [missingTagIds, setMissingTagIds] = useState<ReadonlySet<string>>();
  const [checkedViews, setCheckedViews] = useState<ListViewSummary<ProjectListViewFilters>[]>();
  const [tagEditsVersion, setTagEditsVersion] = useState(0);
  const [checkedTagEditsVersion, setCheckedTagEditsVersion] = useState(-1);
  const checkedViewClientIdsRef = useRef<Set<string>>(new Set());

  const projectListViewAdapter = useMemo(() => createProjectListViewAdapter({
    defaultFilters: pickProjectViewFilters(DEFAULT_PROJECT_FILTERS as Record<string, unknown>),
    defaultSort: DEFAULT_PROJECT_SORT,
    defaultPageSize: DEFAULT_PROJECT_FILTERS.pageSize ?? 10,
    known: { clientIds: knownClientIds, missingTagIds },
  }), [knownClientIds, missingTagIds]);

  const handleListViewApply = useCallback((next: ProjectListLiveState, meta: { viewId: string | null }) => {
    if (filterUpdateTimeoutRef.current) {
      clearTimeout(filterUpdateTimeoutRef.current);
      filterUpdateTimeoutRef.current = null;
    }
    // A view replaces the whole filter set (search included) and starts at page 1.
    const nextFilters: ProjectListFilters = {
      ...DEFAULT_PROJECT_FILTERS,
      ...next.filters,
      page: 1,
      pageSize: next.pageSize,
    };
    setActiveFilters(nextFilters);
    activeFiltersRef.current = nextFilters;
    // Filters and view in one write; the hook's own write is disabled (ownsUrl).
    updateURLWithFilters(nextFilters, meta.viewId);
    setTableSort(next.sort);
    setColumnSizing(next.columnSizing);
    setViewApplyToken((token) => token + 1);
  }, [updateURLWithFilters]);

  const listViews = useListViews({
    adapter: projectListViewAdapter,
    live: listViewLive,
    searchText: activeFilters.searchQuery,
    onApply: handleListViewApply,
    urlHasExplicitState: entryUrlHasFilters.current,
    // Projects mirror their filters into the URL, so they own the single write.
    ownsUrl: true,
    ready: checkedViews !== undefined,
  });

  const savedViews = listViews.views;
  const savedViewsLoading = listViews.isLoading;
  useEffect(() => {
    if (savedViewsLoading) return;
    let cancelled = false;
    void (async () => {
      const referenced = new Set(collectViewClientIds(savedViews));
      const tagIds = new Set(savedViews.flatMap((view) => view.settings.filters?.tagIds ?? []));
      // A `?view=` link can open a view the list does not include; its client counts too.
      const requestedViewId = new URLSearchParams(window.location.search).get(LIST_VIEW_URL_PARAM);
      if (requestedViewId && !savedViews.some((view) => view.view_id === requestedViewId)) {
        try {
          const requested = await getListView(requestedViewId);
          if (requested && !('actionError' in requested) && !('permissionError' in requested)) {
            collectViewClientIds([requested as { settings: { filters?: { clientId?: string } | null } }])
              .forEach((id) => referenced.add(id));
            if (requested.list_key === 'projects') {
              const requestedFilters = requested.settings.filters as ProjectListViewFilters | undefined;
              requestedFilters?.tagIds?.forEach((id) => tagIds.add(id));
            }
          }
        } catch (error) {
          console.error('[projects] failed to load requested view', error);
        }
      }
      const unchecked = Array.from(referenced).filter((id) => !checkedViewClientIdsRef.current.has(id));
      const [existingClients, existingTags] = await Promise.all([
        unchecked.length > 0 ? resolveKnownClientIds(unchecked, getExistingClientIds) : undefined,
        tagIds.size > 0 ? findExistingSavedFilterTagIds({ project: [...tagIds] }).catch((error) => {
          console.error('[projects] failed to verify saved-view tags', error);
          return undefined;
        }) : undefined,
      ]);
      if (cancelled) return;
      if (existingClients) {
        unchecked.forEach((id) => checkedViewClientIdsRef.current.add(id));
        setKnownClientIds((previous) => new Set([...(previous ?? []), ...existingClients]));
      }
      const verified = existingTags && !isTagActionError(existingTags) && Array.isArray(existingTags.project)
        ? new Set(existingTags.project) : undefined;
      setMissingTagIds(verified && new Set([...tagIds].filter((id) => !verified.has(id))));
      setCheckedViews(savedViews);
      setCheckedTagEditsVersion(tagEditsVersion);
    })();
    return () => {
      cancelled = true;
    };
  }, [savedViews, savedViewsLoading, getExistingClientIds, tagEditsVersion]);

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
    const query = activeFilters.searchQuery?.trim();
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
  }, [activeFilters.searchQuery, smartSearch.active]);

  // The chips alone. This is the list smart search scores; the keyword filter
  // is applied on top of it below for the ordinary table.
  const chipFilteredProjects = useMemo(() => {
    const { status, projectStatus, tags, tagIds, clientId, contactId, managerId } = activeFilters;

    let filtered = projects.filter(project =>
      status === 'all' ||
      (status === 'active' && !project.is_inactive) ||
      (status === 'inactive' && project.is_inactive)
    );

    // Apply project status filter. 'open' hides closed statuses (default, like the
    // tickets dashboard), 'all' shows everything, any other value is a specific status id.
    if (projectStatus && projectStatus !== 'all') {
      filtered = filtered.filter(project => {
        if (projectStatus === 'open') return project.is_closed !== true;
        return project.status === projectStatus;
      });
    }

    // Apply tag filter if tags are selected
    if (tagIds?.length || tags?.length) {
      filtered = filtered.filter(project => {
        const projectTags = projectTagsRef.current[project.project_id || ''] || [];
        return projectTags.some((tag) => tagIds?.length
          ? Boolean(tag.definition_tag_id && tagIds.includes(tag.definition_tag_id))
          : tags?.includes(tag.tag_text));
      });
    }

    // Apply client filter
    if (clientId) {
      filtered = filtered.filter(project => project.client_id === clientId);
    }

    // Apply contact filter
    if (contactId) {
      filtered = filtered.filter(project => project.contact_name_id === contactId);
    }

    // Apply project manager filter
    if (managerId) {
      filtered = filtered.filter(project => project.assigned_to === managerId);
    }

    // Apply deadline filter
    if (deadlineFilterValue?.date) {
      filtered = filtered.filter(project => {
        if (!project.end_date) return false;
        const projectDeadline = new Date(project.end_date);
        const filterDate = deadlineFilterValue.date!;

        switch (deadlineFilterValue.type) {
          case 'before':
            return projectDeadline < filterDate;
          case 'after':
            return projectDeadline > filterDate;
          case 'on':
            const projectDay = projectDeadline.toISOString().split('T')[0];
            const filterDay = filterDate.toISOString().split('T')[0];
            return projectDay === filterDay;
          case 'between':
            if (!deadlineFilterValue.endDate) return false;
            return projectDeadline >= filterDate && projectDeadline <= deadlineFilterValue.endDate;
          default:
            return true;
        }
      });
    }

    // Sort projects alphabetically with natural numeric ordering (e.g. "Project 2" before "Project 10")
    filtered.sort(compareProjectsByName);

    return filtered;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- tagsVersion tracks projectTagsRef mutations
  }, [projects, activeFilters, deadlineFilterValue, tagsVersion]);

  const filteredProjects = useMemo(() => {
    const search = (activeFilters.searchQuery || '').toLowerCase();
    if (!search) {
      return chipFilteredProjects;
    }
    return chipFilteredProjects.filter(project =>
      indexedSearchProjectIds
        ? (typeof project.project_id === 'string' && indexedSearchProjectIds.has(project.project_id)) || projectNameMatchesSearch(project, search)
        : projectNameMatchesSearch(project, search)
    );
  }, [chipFilteredProjects, activeFilters.searchQuery, indexedSearchProjectIds]);

  // Smart search scores the chip-filtered set; the typed text is the Jev query, not a filter.
  const smartSearchScope = useMemo(
    (): ProjectSmartSearchScope => ({ projectIds: chipFilteredProjects.map((project) => project.project_id) }),
    [chipFilteredProjects]
  );
  const smartSearchScopeKey = useMemo(() => smartSearchScope.projectIds.join(','), [smartSearchScope]);
  const smartSearchScopeStale = smartSearch.active && smartSearch.scopeKey !== smartSearchScopeKey;

  const runSmartSearch = useCallback((rawQuery: string) => {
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
    if (smartSearch.active && !(activeFilters.searchQuery ?? '')) {
      exitSmartSearch();
    }
  }, [smartSearch.active, activeFilters.searchQuery, exitSmartSearch]);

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

  const onQuickViewClient = (clientId: string) => {
    if (clientDrawer) {
      clientDrawer.openClientDrawer(clientId);
      return;
    }
    void (async () => {
      try {
        const client = await getClientById(clientId);
        if (client) {
          setQuickViewClient(client);
          setIsQuickViewOpen(true);
        }
      } catch (error) {
        console.error('[projects] failed to load client for quick view', error);
      }
    })();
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
      width: '8%',
      render: (text: string, record: IProject) => {
        return record.project_id
          ? <Link href={`/msp/projects/${record.project_id}`} className="text-blue-600 hover:text-blue-800">{text || projectListT('notAvailable', 'N/A')}</Link>
          : <span>{text || projectListT('notAvailable', 'N/A')}</span>;
      },
    },
    {
      title: projectListT('columns.projectName', 'Project name'),
      dataIndex: 'project_name',
      width: '15%',
      render: (_text: string, record: IProject) => <ProjectListProjectName project={record} fallback={projectListT('projectNameRedacted', 'Project name hidden')} />,
    },
    {
      title: projectListT('columns.client', 'Client'),
      dataIndex: 'client_id',
      width: '12%',
      render: (value, record) => {
        if (!value || !record.client_name) return <ClientNameCell clientName={null} />;

        return (
          <ClientNameCell clientId={value} clientName={record.client_name} logoUrl={record.client_logo_url ?? null}>
            <button
              onClick={(e) => {
                e.stopPropagation();
                onQuickViewClient(value);
              }}
              className="text-blue-500 hover:underline text-left whitespace-normal break-words"
            >
              {record.client_name}
            </button>
          </ClientNameCell>
        );
      }
    },
    {
      title: projectListT('columns.contact', 'Contact'),
      dataIndex: 'contact_name',
      width: '10%',
      render: (name: string | null) => name || projectListT('noContact', 'No contact'),
    },
    {
      title: projectListT('columns.status', 'Status'),
      dataIndex: 'status_name',
      width: '8%',
      render: (_: string | null, record: IProject) => (
        <div className="inline-flex items-center px-2.5 py-0.5 text-sm text-gray-800">
          {record.status_name || projectListT('statusUnknown', 'Unknown')}
        </div>
      ),
    },
    {
      title: projectListT('columns.deadline', 'Deadline'),
      dataIndex: 'end_date',
      width: '8%',
      render: (value: unknown) => formatDisplayDate(value),
    },
    {
      title: projectListT('columns.created', 'Created'),
      dataIndex: 'created_at',
      width: '8%',
      render: (value: unknown) => formatDisplayDate(value),
    },
    {
      title: projectListT('columns.projectManager', 'Project manager'),
      dataIndex: 'assigned_to',
      width: '12%',
      render: (userId: string | null, record: IProject) => {
        if (!userId) return projectListT('unassigned', 'Unassigned');
        const user = record.assigned_user;
        return user ? `${user.first_name} ${user.last_name}` : projectListT('unassigned', 'Unassigned');
      }
    },
    {
      title: projectListT('columns.tags', 'Tags'),
      dataIndex: 'tags',
      width: '14%',
      render: (value: string, record: IProject) => {
        if (!record.project_id) return null;
        
        return (
          <TagManager
            entityId={record.project_id}
            entityType="project"
            initialTags={projectTagsRef.current[record.project_id] || []}
            onTagsChange={(tags) => handleTagsChange(record.project_id!, tags)}
          />
        );
      },
    },
    {
      title: projectListT('columns.actions', 'Actions'),
      dataIndex: 'actions',
      width: '5%',
      render: (_: unknown, record: IProject) => (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              id={`project-actions-${record.project_id}`}
              variant="ghost"
              size="sm"
              className="h-8 w-8 p-0"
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

  const statusOptions = useMemo(() => [
    { value: 'all', label: projectListT('statusOptions.all', 'All projects') },
    { value: 'active', label: projectListT('statusOptions.active', 'Active projects') },
    { value: 'inactive', label: projectListT('statusOptions.inactive', 'Inactive projects') }
  ], [projectListT]);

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

  return (
    <div>
      <PageHeader
        className="mb-6"
        title={t('title', 'Projects')}
        actions={canCreateProjects && (
          <>
            <Button
              id='create-from-template-button'
              onClick={() => setShowApplyTemplate(true)}
              variant="outline"
            >
              <FileText className="h-4 w-4 mr-2" />
              {projectListT('createFromTemplate', 'Create from template')}
            </Button>
            <Button id='add-project-button' onClick={openProjectQuickAdd}>
              {projectListT('addProject', 'Add project')}
            </Button>
          </>
        )}
      />

      {/* Filter section */}
      <div className="mb-6 flex flex-wrap items-center gap-2">
          {/* Search bar */}
          <div className="relative p-0.5 shrink-0">
            <SearchInput
              placeholder={smartSearchAvailable
                ? projectListT('searchSmart', 'Search projects, tasks, and comments… Enter for smart search')
                : projectListT('searchPlaceholder', 'Search projects, tasks, and comments')}
              className="py-2 w-64 h-9 text-sm"
              value={activeFilters.searchQuery || ''}
              onChange={(e) => handleFilterChange({ searchQuery: e.target.value || undefined })}
              onClear={() => handleFilterChange({ searchQuery: undefined })}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && smartSearchAvailable && (activeFilters.searchQuery ?? '').trim().length > 0) {
                  e.preventDefault();
                  runSmartSearch(activeFilters.searchQuery ?? '');
                } else if (e.key === 'Escape' && smartSearch.active) {
                  handleFilterChange({ searchQuery: undefined });
                }
              }}
            />
          </div>
          {smartSearchAvailable && (
            <Button
              id="projects-smart-search-run"
              variant={smartSearch.active ? 'soft' : 'outline'}
              onClick={() => runSmartSearch(activeFilters.searchQuery ?? '')}
              disabled={(activeFilters.searchQuery ?? '').trim().length === 0}
              title={t('smartSearch.runTitle', 'Score the filtered projects against this query')}
              className="shrink-0 flex items-center gap-1"
            >
              <Sparkles className="h-4 w-4" />
              {t('smartSearch.run', 'Smart search')}
            </Button>
          )}

          {/* Status filter */}
          <div className="relative z-10 shrink-0">
            <CustomSelect
              options={statusOptions}
              value={activeFilters.status || 'active'}
              onValueChange={(value) => handleFilterChange({ status: value as 'all' | 'active' | 'inactive' })}
              placeholder={projectListT('statusPlaceholder', 'Select status')}
              customStyles={{
                content: 'mt-1'
              }}
            />
          </div>

          {/* Project status filter (workflow status / closed flag) */}
          <div className="relative z-10 shrink-0">
            <CustomSelect
              id="project-status-filter"
              options={projectStatusOptions}
              value={activeFilters.projectStatus || 'open'}
              onValueChange={(value) => handleFilterChange({ projectStatus: value })}
              placeholder={projectListT('projectStatusPlaceholder', 'Filter by status')}
              customStyles={{
                content: 'mt-1'
              }}
            />
          </div>

          {/* Client filter */}
          <ClientPicker
            id="project-client-filter"
            onSelect={(clientId) => handleFilterChange({ clientId: clientId || undefined })}
            selectedClientId={activeFilters.clientId || null}
            filterState={clientFilterState}
            onFilterStateChange={setClientFilterState}
            clientTypeFilter={clientClientTypeFilter}
            onClientTypeFilterChange={setClientClientTypeFilter}
            fitContent={true}
            triggerButtonClassName="bg-white dark:bg-[rgb(var(--color-card))]"
          />

          {/* Contact filter */}
          <ContactPicker
            id="project-contact-filter"
            contacts={contacts}
            value={activeFilters.contactId || ''}
            onValueChange={(value) => handleFilterChange({ contactId: value || undefined })}
            clientId={activeFilters.clientId || undefined}
            placeholder={projectListT('contactPlaceholder', 'Filter by contact')}
            buttonWidth="fit"
            onAddNew={() => setIsQuickAddContactOpen(true)}
          />
          {renderQuickAddContact({
            isOpen: isQuickAddContactOpen,
            onClose: () => setIsQuickAddContactOpen(false),
            onContactAdded: (newContact) => {
              setContacts((prevContacts) => {
                const existingIndex = prevContacts.findIndex((contact) => contact.contact_name_id === newContact.contact_name_id);
                if (existingIndex >= 0) {
                  const nextContacts = [...prevContacts];
                  nextContacts[existingIndex] = newContact;
                  return nextContacts;
                }
                return [...prevContacts, newContact];
              });
              handleFilterChange({ contactId: newContact.contact_name_id });
              setIsQuickAddContactOpen(false);
            },
            selectedClientId: activeFilters.clientId || undefined,
          })}

          {/* Project Manager filter */}
          <UserPicker
            value={activeFilters.managerId || ''}
            onValueChange={(value) => handleFilterChange({ managerId: value || undefined })}
            users={users}
            getUserAvatarUrlsBatch={getUserAvatarUrlsBatchAction}
            placeholder={projectListT('managerPlaceholder', 'All managers')}
            buttonWidth="fit"
            labelStyle="none"
            triggerClassName="bg-white dark:bg-[rgb(var(--color-card))]"
          />

          {/* Deadline filter */}
          <DeadlineFilter
            id="project-deadline-filter"
            value={deadlineFilterValue}
            onChange={(value) => {
              if (value) {
                handleFilterChange({
                  deadlineType: value.type,
                  deadlineDate: value.date ? value.date.toISOString().split('T')[0] : undefined,
                  deadlineEndDate: value.endDate ? value.endDate.toISOString().split('T')[0] : undefined,
                });
              } else {
                handleFilterChange({
                  deadlineType: undefined,
                  deadlineDate: undefined,
                  deadlineEndDate: undefined,
                });
              }
            }}
            placeholder={projectListT('deadlinePlaceholder', 'Filter by deadline')}
          />

          {/* Tag filter */}
          <TagFilter
            tags={allUniqueTags}
            selectedTags={selectedTagTexts}
            onToggleTag={(text) => {
              const id = allUniqueTags.find((tag) => tag.tag_text === text)?.tag_id;
              if (!id) return;
              const next = selectedTagIds.includes(id)
                ? selectedTagIds.filter((selected) => selected !== id)
                : [...selectedTagIds, id];
              handleFilterChange({ tags: undefined, tagIds: next.length > 0 ? next : undefined });
            }}
            onClearTags={() => handleFilterChange({ tags: undefined, tagIds: undefined })}
            triggerClassName="bg-white dark:bg-[rgb(var(--color-card))]"
          />

          <Button
            id="clear-all-filters-button"
            variant="ghost"
            size="sm"
            onClick={() => {
              handleFilterChange({
                searchQuery: undefined,
                status: 'active',
                clientId: undefined,
                contactId: undefined,
                managerId: undefined,
                tags: undefined,
                tagIds: undefined,
                deadlineType: undefined,
                deadlineDate: undefined,
                deadlineEndDate: undefined,
              });
              setClientFilterState('all');
              setClientClientTypeFilter('all');
            }}
            className={`shrink-0 flex items-center gap-1 ${(activeFilters.searchQuery || activeFilters.status !== 'active' || hasTagFilter || activeFilters.clientId || activeFilters.contactId || activeFilters.managerId || activeFilters.deadlineType) ? 'text-gray-500 hover:text-gray-700' : 'invisible'}`}
            disabled={!(activeFilters.searchQuery || activeFilters.status !== 'active' || hasTagFilter || activeFilters.clientId || activeFilters.contactId || activeFilters.managerId || activeFilters.deadlineType)}
          >
            <XCircle className="h-4 w-4" />
            {t('resetFilters', 'Reset')}
          </Button>
          <div className="ml-auto shrink-0">
            {checkedViews === savedViews && checkedTagEditsVersion === tagEditsVersion && (
              <ListViewPicker id="projects-view-picker" controller={listViews} />
            )}
          </div>
      </div>

      <div className="bg-white shadow rounded-lg p-4">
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
              onRowMetadata={handleSmartSearchRowMetadata}
              onExit={exitSmartSearch}
            />
          ) : (
            <DataTable
              key={`${activeFilters.page}-${activeFilters.pageSize}-${viewApplyToken}`}
              id="projects-table"
              data={filteredProjects}
              columns={columns}
              pagination={true}
              currentPage={activeFilters.page || 1}
              onPageChange={(page) => handleFilterChange({ page })}
              pageSize={activeFilters.pageSize || 10}
              onItemsPerPageChange={(pageSize) => handleFilterChange({ pageSize, page: 1 })}
              initialSorting={[{ id: tableSort.by, desc: tableSort.direction === 'desc' }]}
              onSortChange={(by, direction) => setTableSort({ by, direction })}
              columnSizing={columnSizing}
              onColumnSizingChange={setColumnSizing}
            />
          )}
        </ShortcutActiveRegion>
      </div>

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

      {/* Client Quick View Drawer */}
      <Drawer
        isOpen={isQuickViewOpen}
        onClose={() => {
          setIsQuickViewOpen(false);
          setQuickViewClient(null);
        }}
      >
        {quickViewClient && renderClientDetails({
            client: quickViewClient,
            isInDrawer: true,
            quickView: true,
          })}
      </Drawer>
    </div>
  );
}
