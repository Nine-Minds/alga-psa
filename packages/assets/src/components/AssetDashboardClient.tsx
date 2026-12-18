'use client';

import { useAssetSurfaceControls } from '../context/AssetSurfaceAccessContext';
import { useState, useEffect, useMemo, useCallback, useRef, type ReactNode } from 'react';
import { useAssetCrossFeature } from '../context/AssetCrossFeatureContext';
import { useRegisterUIComponent } from '@alga-psa/ui/ui-reflection/useRegisterUIComponent';
import { withDataAutomationId } from '@alga-psa/ui/ui-reflection/withDataAutomationId';
import { useClientDrawer } from '@alga-psa/ui';
import { useFeatureFlag } from '@alga-psa/ui/hooks/useFeatureFlag';
import { Card } from '@alga-psa/ui/components/Card';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { CustodyBadge, useCustodyBadges } from './custody/CustodyBadge';
import { RmaBadge, useRmaBadges } from './warranty/RmaBadge';
import { AssetAgentCell, AssetCoverageCell, AssetIdentityMeta, AssetPatchingCell } from './assetListCells';
import ClientNameCell from '@alga-psa/ui/components/ClientNameCell';
import { Button } from '@alga-psa/ui/components/Button';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { usePrintAction } from '@alga-psa/ui/components/PrintButton';
import {
  createPrintColumnsFromColumnDefinitions,
  PrintOptionsDialog,
  usePrintColumnSelection,
} from '@alga-psa/ui/components/PrintOptionsDialog';
import { ShareActionsMenu, type ShareAction } from '@alga-psa/ui/components/ShareActionsMenu';
import { PrintableTable } from '@alga-psa/ui/components/PrintableTable';
import { Input } from '@alga-psa/ui/components/Input';
import { SearchInput } from '@alga-psa/ui/components/SearchInput';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import { ContactPicker } from '@alga-psa/ui/components/ContactPicker';
import CustomSelect, { type SelectOption } from '@alga-psa/ui/components/CustomSelect';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator
} from '@alga-psa/ui/components/DropdownMenu';
import type { Asset, AssetGroup, CheckoutAcceptanceState, CheckoutHolderKind, AssetGroupKind, AssetListResponse, AssetQueryParams, AssetStatus, ClientMaintenanceSummary, ColumnDefinition, IClientLocation, IContact } from '@alga-psa/types';
import { bulkDeleteAssets, bulkUpdateAssets, getClientMaintenanceSummaries, listAssets } from '../actions/assetActions';
import { assetActionErrorMessage, isAssetActionError, unwrapAssetActionResult } from '../actions/assetActionErrors';
import { bulkCheckInAssets, bulkCheckOutAssets } from '../actions/assetCheckoutActions';
import { CheckoutHolderChip } from './checkouts/CheckoutHolderChip';
import { CheckOutDialog, type CheckOutConfirmPayload } from './checkouts/CheckOutDialog';
import {
  DEFAULT_CHECKOUT_HOLDER_KINDS,
  acceptanceBadgeVariant,
  acceptanceStateLabel,
  formatExpectedCheckinDate,
  holderKindLabel,
} from './checkouts/checkoutUiUtils';
import { loadAssetDetailDrawerData } from '../actions/assetDrawerActions';
import { getClientByIdForAssets, getClientContactsForAssets, getClientLocationsForAssets } from '../actions/clientLookupActions';
import { addAssetsToGroup, createAssetGroup, listAssetGroups } from '../actions/assetGroupActions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useClientPickerSearch } from '@alga-psa/ui/context';
import { useRangeSelection } from '@alga-psa/ui/hooks';
import { toast } from 'react-hot-toast';
import { formatClientLocation } from '../lib/formatClientLocation';
import { QuickAddAsset } from './QuickAddAsset';
import Link from 'next/link';
import LabelFirstAssetIntake from './LabelFirstAssetIntake';
import { AssetCommandPalette } from './AssetCommandPalette';
import { AssetTypeBreakdownCard } from './AssetTypeBreakdownCard';
import { useAssetTypeRegistry } from './shared/useAssetTypeOptions';
import { buildAssetStatusOptions, useAssetStatusRegistry } from './shared/useAssetStatusOptions';
import { assetStatusLabel } from '../lib/assetStatus';
import { formatAssetImportSourcesText, formatImportSourceSystem } from '../lib/assetImportSourceDisplay';
import { fallbackAssetTypeLabel, resolveAssetTypeLabel } from '../lib/assetTypeDisplay';
import { isBuiltinAssetTypeSlug } from '../lib/assetTypeAttributes';
import { getIconComponent } from '@alga-psa/ui/components/IconPicker';
import { BulkActionBar } from '@alga-psa/ui/components/BulkActionBar';
import { ShortcutActiveRegion, useCatalogShortcut, usePageCreateShortcut, useShortcutScope } from '@alga-psa/ui/keyboard-shortcuts';
import { AssetDetailDrawerClient } from './AssetDetailDrawerClient';
import { RmmStatusIndicator } from './RmmStatusIndicator';
import {
  useFormatRmmAgentStatus,
  useRmmAgentStatusOptions,
} from '../hooks/useRmmAgentStatusOptions';
import {
  ASSET_DRAWER_TABS,
  type AssetDrawerTab,
  tabToPanelParam,
  type AssetDrawerServerData,
} from './AssetDetailDrawer.types';
import { Monitor, Server, Smartphone, Printer, Network, Boxes, Clock, AlertTriangle, TrendingUp, Filter, MoreVertical, ChevronDown, RefreshCw, X, Settings2, Trash2, MapPin, CircleDot, UserPlus, LogIn, LogOut } from 'lucide-react';
import { MAX_LABELS_PER_REQUEST } from '@alga-psa/types';
import { LabelPrintDialog } from '@alga-psa/ui/components/labels/LabelPrintDialog';
import { useListViews } from '@alga-psa/list-views/hooks';
import {
  DEFAULT_ASSET_LIST_URL_STATE,
  assetDetailHref,
  assetListQueryKey,
  buildAssetListSearch,
  buildAssetQueryParams,
  encodeAssetListFilters,
  hasExplicitAssetListState,
  parseAssetListFilters,
  type AssetListUrlState,
} from '../lib/assetListUrlState';
import { ListViewPicker } from '@alga-psa/list-views/components';
import {
  assetColumnsFromView,
  assetColumnsToView,
  createAssetListViewAdapter,
  type AssetListLiveState,
} from '../lib/assetListViewAdapter';

interface AssetDashboardClientProps {
  initialAssets: AssetListResponse;
  /**
   * The list state the server parsed from the URL and fetched `initialAssets` with.
   * Absent: the dashboard starts from its defaults and fetches on mount.
   */
  initialListState?: AssetListUrlState;
}

/** The column chooser's starting selection, in display order. */
const DEFAULT_VISIBLE_ASSET_COLUMNS = [
  'select',
  'name',
  'agent',
  'patching',
  'coverage',
  'client_name',
  'location',
  'actions',
] as const satisfies readonly ColumnKey[];

type ColumnKey =
  | 'select'
  | 'name'
  | 'asset_tag'
  | 'asset_type'
  | 'details'
  | 'status'
  | 'agent_status'
  // Composite cells (see assetListCells): each pairs a signal with its
  // qualifier. 'agent_status' is kept as the plain single-value column so the
  // column picker and print selection still offer the old, narrower rendering.
  | 'agent'
  | 'patching'
  | 'coverage'
  | 'client_name'
  | 'contact_name'
  // S36 (asset-checkout flag): replace contact_name when the flag is on.
  | 'held_by'
  | 'due'
  | 'manufacturer'
  | 'model'
  | 'group'
  | 'import_source'
  | 'location'
  | 'actions';

/**
 * Status badge tone per lifecycle kind. Full class strings on purpose —
 * Tailwind's JIT cannot see a template-interpolated class name.
 */
const STATUS_KIND_BADGE: Record<string, { pill: string; dot: string }> = {
  deployable: {
    pill: 'bg-[rgb(var(--badge-success-bg))] text-[rgb(var(--badge-success-text))] ring-1 ring-[rgb(var(--badge-success-border))]',
    dot: 'bg-[rgb(var(--badge-success-text))]',
  },
  pending: {
    pill: 'bg-[rgb(var(--badge-warning-bg))] text-[rgb(var(--badge-warning-text))] ring-1 ring-[rgb(var(--badge-warning-border))]',
    dot: 'bg-[rgb(var(--badge-warning-text))]',
  },
  undeployable: {
    pill: 'bg-[rgb(var(--badge-default-bg))] text-[rgb(var(--badge-default-text))] ring-1 ring-[rgb(var(--badge-default-border))]',
    dot: 'bg-[rgb(var(--badge-default-text))]',
  },
  archived: {
    pill: 'bg-[rgb(var(--badge-default-bg))] text-[rgb(var(--badge-default-text))] ring-1 ring-[rgb(var(--badge-default-border))]',
    dot: 'bg-[rgb(var(--badge-default-text))]',
  },
};

const TYPE_OPTIONS: string[] = ['workstation', 'server', 'network_device', 'mobile_device', 'printer'];
const ASSETS_PRINT_PAGE_SIZE = 5000;

export default function AssetDashboardClient({ initialAssets, initialListState }: AssetDashboardClientProps) {
  const seed = initialListState ?? DEFAULT_ASSET_LIST_URL_STATE;
  // What the server's seat authority closes for this user: those controls are left out, not disabled.
  const { canCreate, canUpdate, canDelete } = useAssetSurfaceControls();
  const { t } = useTranslation('msp/assets');
  const clientDrawer = useClientDrawer();
  const assetTypeEntries = useAssetTypeRegistry();
  const customAssetTypes = useMemo(
    () => (assetTypeEntries ?? []).filter((entry) => !entry.is_builtin),
    [assetTypeEntries]
  );
  // F311: built-in slugs first (existing labels), then tenant custom types
  // from the registry in registry order.
  const typeFilterOptions = useMemo(
    () => [...TYPE_OPTIONS, ...customAssetTypes.map((entry) => entry.slug)],
    [customAssetTypes]
  );
  const rmmManagedOptions = useMemo(() => [
    {
      value: 'managed',
      label: t('assetDashboardClient.filters.rmmManaged.managed', {
        defaultValue: 'RMM Managed'
      })
    },
    {
      value: 'unmanaged',
      label: t('assetDashboardClient.filters.rmmManaged.unmanaged', {
        defaultValue: 'Not Managed'
      })
    }
  ], [t]);
  useRegisterUIComponent({
    id: 'asset-dashboard',
    type: 'container',
    label: t('assetDashboardClient.reflection.label', { defaultValue: 'Asset Dashboard' })
  });

  const [assets, setAssets] = useState<Asset[]>(initialAssets.assets);
  const [totalAssets, setTotalAssets] = useState(initialAssets.total);
  const [assetTypeCounts, setAssetTypeCounts] = useState(initialAssets.asset_type_counts);
  const [pageSize, setPageSize] = useState(initialListState?.pageSize ?? (initialAssets.limit || 10));
  const [currentPage, setCurrentPage] = useState(initialListState?.page ?? (initialAssets.page || 1));
  const [maintenanceSummaries, setMaintenanceSummaries] = useState<Record<string, ClientMaintenanceSummary>>({});
  const [assetsLoading, setAssetsLoading] = useState(false);
  const [maintenanceLoading, setMaintenanceLoading] = useState(false);
  const loading = assetsLoading || maintenanceLoading;

  const [searchTerm, setSearchTerm] = useState(seed.search);
  const [debouncedSearchTerm, setDebouncedSearchTerm] = useState(seed.search);
  const [sourceIdFilter, setSourceIdFilter] = useState(seed.sourceId);
  const [debouncedSourceIdFilter, setDebouncedSourceIdFilter] = useState(seed.sourceId);
  const [sortBy, setSortBy] = useState<string>(seed.sortBy);
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>(seed.sortDirection);
  const [statusFilters, setStatusFilters] = useState<string[]>(seed.statuses);
  // F021: status filter + bulk options come from the tenant's status registry.
  const { statuses: assetStatuses } = useAssetStatusRegistry();
  const [typeFilters, setTypeFilters] = useState<string[]>(seed.types);
  const [clientFilters, setClientFilters] = useState<string[]>(seed.clientIds);
  const [clientFilterState, setClientFilterState] = useState<'all' | 'active' | 'inactive'>('active');
  const [clientTypeFilter, setClientTypeFilter] = useState<'all' | 'company' | 'individual'>('all');
  const [agentStatusFilters, setAgentStatusFilters] = useState<string[]>(seed.agentStatuses);
  const [rmmManagedFilter, setRmmManagedFilter] = useState<string[]>(seed.rmmManaged);
  const [visibleColumnIds, setVisibleColumnIds] = useState<ColumnKey[]>(() => [...DEFAULT_VISIBLE_ASSET_COLUMNS]);
  const [columnSizing, setColumnSizing] = useState<Record<string, number> | undefined>(undefined);
  const [selectedAssetIds, setSelectedAssetIds] = useState<string[]>([]);
  const [isPrintLabelsOpen, setIsPrintLabelsOpen] = useState(false);
  const [isBulkStatusOpen, setIsBulkStatusOpen] = useState(false);
  // F039: bulk assignment only makes sense inside one client — a contact
  // belongs to a client, so a mixed selection has no valid picker.
  const [isBulkAssignOpen, setIsBulkAssignOpen] = useState(false);
  const [bulkContacts, setBulkContacts] = useState<IContact[]>([]);
  // F075: grouping only makes sense inside one client, like assignment.
  const [isBulkGroupOpen, setIsBulkGroupOpen] = useState(false);
  const [clientGroups, setClientGroups] = useState<AssetGroup[]>([]);
  const [bulkGroupId, setBulkGroupId] = useState<string>('');
  const [newGroupName, setNewGroupName] = useState('');
  const [newGroupKind, setNewGroupKind] = useState<AssetGroupKind>('bundle');
  const [groupFilter, setGroupFilter] = useState<string>(seed.group);
  // C4: '' = any. Ownership and "in MSP custody" are server-side listAssets params.
  const [ownershipFilter, setOwnershipFilter] = useState<'' | 'client' | 'msp'>(seed.ownership);
  const [inCustodyFilter, setInCustodyFilter] = useState<'' | 'yes' | 'no'>(seed.inCustody);
  // Site audits: one select over two server params — the last verdict, or
  // "nothing has looked at this device in 90 days".
  const [auditFilter, setAuditFilter] = useState<'' | 'present' | 'missing' | 'never' | 'stale90'>(seed.audit);
  // S36 / F022-F023 (asset-checkout flag): holder/due filters and bulk Check out / Check in. Off: none of this renders.
  const checkoutFlag = useFeatureFlag('asset-checkout', { defaultValue: false });
  const checkoutEnabled = checkoutFlag.enabled === true;
  const [holderKindFilter, setHolderKindFilter] = useState<'' | CheckoutHolderKind>(seed.holderKind);
  const [overdueFilter, setOverdueFilter] = useState<'' | 'overdue'>(seed.overdue);
  const [acceptanceFilter, setAcceptanceFilter] = useState<'' | CheckoutAcceptanceState>(seed.acceptance);
  const [isBulkCheckOutOpen, setIsBulkCheckOutOpen] = useState(false);
  const [isBulkCheckInOpen, setIsBulkCheckInOpen] = useState(false);
  const [confirmBulkWorkspace, setConfirmBulkWorkspace] = useState(false);
  const [isBulkLocationOpen, setIsBulkLocationOpen] = useState(false);
  const [isBulkDeleteOpen, setIsBulkDeleteOpen] = useState(false);
  const [bulkStatusValue, setBulkStatusValue] = useState<string>('active');
  const [bulkLocationMode, setBulkLocationMode] = useState<'saved' | 'custom' | 'clear'>('saved');
  const [bulkLocationId, setBulkLocationId] = useState<string>('');
  const [bulkCustomLocation, setBulkCustomLocation] = useState<string>('');
  const [bulkLocations, setBulkLocations] = useState<IClientLocation[]>([]);
  const [bulkLocationsLoading, setBulkLocationsLoading] = useState(false);
  const [bulkActionLoading, setBulkActionLoading] = useState(false);
  const [printAssets, setPrintAssets] = useState<Asset[]>([]);
  const [drawerAssetId, setDrawerAssetId] = useState<string | null>(null);
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [activeDrawerTab, setActiveDrawerTab] = useState<AssetDrawerTab>(ASSET_DRAWER_TABS.OVERVIEW);
  const [drawerData, setDrawerData] = useState<AssetDrawerServerData>({ asset: null });
  const [drawerError, setDrawerError] = useState<string | null>(null);
  const [drawerLoading, setDrawerLoading] = useState(false);
  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = useState(false);
  const [ticketDialogAsset, setTicketDialogAsset] = useState<Asset | null>(null);
  const { renderQuickAddTicket } = useAssetCrossFeature();
  const lastRequestIdRef = useRef<number>(0);
  const lastAssetsRequestIdRef = useRef<number>(0);
  // null until the first fetch effect runs. Which query the list last settled on,
  // so a change resets to page 1 but an externally applied state (popstate) keeps its page.
  const lastAssetsQueryKeyRef = useRef<string | null>(null);
  // The signature (query + page + refresh) SSR already fetched; matching it skips the duplicate mount fetch.
  const ssrFetchSignatureRef = useRef<string | null | undefined>(initialListState ? undefined : null);
  const [refreshCounter, setRefreshCounter] = useState(0);
  const liveListStateRef = useRef<AssetListUrlState>(seed);

  const refreshAssets = useCallback(() => {
    setRefreshCounter((prev) => prev + 1);
  }, []);

  const loadDrawerData = useCallback(async (assetId: string, tab: AssetDrawerTab) => {
    const requestId = lastRequestIdRef.current + 1;
    lastRequestIdRef.current = requestId;

    setDrawerLoading(true);
    setDrawerError(null);

    try {
      const result = await loadAssetDetailDrawerData({ assetId, panel: tabToPanelParam(tab) });

      if (lastRequestIdRef.current !== requestId) {
        return;
      }

      setDrawerData(result.data ?? { asset: null });
      setDrawerError(result.error ?? null);
    } catch (error) {
      if (lastRequestIdRef.current !== requestId) {
        return;
      }
      console.error('Failed to load asset drawer data', error);
      setDrawerData({ asset: null });
      setDrawerError(t('assetDashboardClient.errors.loadDrawerFailed', {
        defaultValue: 'Unable to load asset details right now. Please try again.'
      }));
    } finally {
      if (lastRequestIdRef.current === requestId) {
        setDrawerLoading(false);
      }
    }
  }, [t]);

  useEffect(() => {
    return () => {
      // No cleanup needed
    };
  }, []);

  useEffect(() => {
    const trimmed = searchTerm.trim();
    const handle = window.setTimeout(() => {
      setDebouncedSearchTerm(trimmed);
    }, 250);

    return () => window.clearTimeout(handle);
  }, [searchTerm]);

  useEffect(() => {
    const trimmed = sourceIdFilter.trim();
    const handle = window.setTimeout(() => {
      setDebouncedSourceIdFilter(trimmed);
    }, 250);

    return () => window.clearTimeout(handle);
  }, [sourceIdFilter]);

  const openDrawerForAsset = useCallback((asset: Asset, tab?: AssetDrawerTab) => {
    const nextTab = tab ?? ASSET_DRAWER_TABS.OVERVIEW;
    if (drawerAssetId !== asset.asset_id) {
      setDrawerAssetId(asset.asset_id);
    }
    if (!isDrawerOpen) {
      setIsDrawerOpen(true);
    }
    if (activeDrawerTab !== nextTab) {
      setActiveDrawerTab(nextTab);
    }
    void loadDrawerData(asset.asset_id, nextTab);
  }, [activeDrawerTab, drawerAssetId, isDrawerOpen, loadDrawerData]);

  const triggerQuickAdd = useCallback(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    params.set('intent', 'new-asset');
    window.history.replaceState(window.history.state, '', `/msp/assets?${params.toString()}`);
  }, []);

  // Raw list query the record pages carry as `returnFilters` (encoded once, in assetDetailHref).
  const getReturnFilters = useCallback(
    () => encodeAssetListFilters(liveListStateRef.current, { checkoutEnabled }).toString(),
    [checkoutEnabled],
  );

  const openAssetRecordPage = useCallback((assetId: string, options?: { newTab?: boolean }) => {
    const url = assetDetailHref(assetId, { returnFilters: getReturnFilters() });
    if (options?.newTab) {
      if (typeof window !== 'undefined') {
        window.open(url, '_blank', 'noopener,noreferrer');
      }
      return;
    }

    if (typeof window === 'undefined') return;
    window.location.assign(url);
  }, [getReturnFilters]);

  const handleCommandSelectAsset = useCallback((asset: Asset) => {
    openDrawerForAsset(asset);
  }, [openDrawerForAsset]);

  const handleDrawerClose = useCallback(() => {
    setIsDrawerOpen(false);
    setDrawerAssetId(null);
    setActiveDrawerTab(ASSET_DRAWER_TABS.OVERVIEW);
    setDrawerData({ asset: null });
    setDrawerError(null);
  }, []);

  const handleDrawerTabChange = useCallback((tab: AssetDrawerTab) => {
    if (activeDrawerTab !== tab) {
      setActiveDrawerTab(tab);
    }
    if (drawerAssetId) {
      void loadDrawerData(drawerAssetId, tab);
    }
  }, [activeDrawerTab, drawerAssetId, loadDrawerData]);

  const assetCommandPaletteShortcut = useCallback(() => {
    setIsCommandPaletteOpen(prev => !prev);
  }, []);

  useShortcutScope('page');
  usePageCreateShortcut(triggerQuickAdd);
  useCatalogShortcut('assets.commandPalette', assetCommandPaletteShortcut);

  const assetsByClient = useMemo(() => {
    return assets.reduce((acc, asset) => {
      if (!asset.client_id) return acc;
      if (!acc[asset.client_id]) acc[asset.client_id] = [];
      acc[asset.client_id].push(asset);
      return acc;
    }, {} as Record<string, Asset[]>);
  }, [assets]);



  useEffect(() => {
    async function loadMaintenanceSummaries() {
      setMaintenanceLoading(true);
      try {
        const clientIds = Object.keys(assetsByClient);
        if (clientIds.length === 0) {
          setMaintenanceSummaries({});
        } else {
          const summaries = unwrapAssetActionResult(await getClientMaintenanceSummaries(clientIds));
          setMaintenanceSummaries(summaries);
        }
      } catch (error) {
        console.error('Error loading maintenance summaries:', error);
      }
      setMaintenanceLoading(false);
    }

    void loadMaintenanceSummaries();
  }, [assetsByClient]);

  const maintenanceStats = useMemo(() => {
    return Object.values(maintenanceSummaries).reduce(
      (acc, summary) => {
        acc.totalSchedules += summary.total_schedules;
        acc.overdueMaintenances += summary.overdue_maintenances;
        acc.upcomingMaintenances += summary.upcoming_maintenances;
        return acc;
      },
      { totalSchedules: 0, overdueMaintenances: 0, upcomingMaintenances: 0 }
    );
  }, [maintenanceSummaries]);

  const filteredCount = totalAssets;
  const hasActiveFilters = Boolean(
    searchTerm ||
    sourceIdFilter.trim() ||
    statusFilters.length > 0 ||
    typeFilters.length > 0 ||
    clientFilters.length > 0 ||
    agentStatusFilters.length > 0 ||
    rmmManagedFilter.length > 0 ||
    ownershipFilter !== '' ||
    inCustodyFilter !== '' ||
    auditFilter !== '' ||
    (checkoutEnabled && (holderKindFilter !== '' || overdueFilter !== '' || acceptanceFilter !== ''))
  );

  const isAllSelected = filteredCount > 0 && assets.every(asset => selectedAssetIds.includes(asset.asset_id));
  const isIndeterminate = selectedAssetIds.length > 0 && !isAllSelected;
  const selectedAssetIdSet = useMemo(() => new Set(selectedAssetIds), [selectedAssetIds]);

  const rangeSelect = useRangeSelection<Asset>({
    items: assets,
    getId: (asset) => asset.asset_id,
    selectedIds: selectedAssetIdSet,
    onSelectedIdsChange: (next) => setSelectedAssetIds(Array.from(next)),
  });
  // Remember each selected asset's client_id so the "single-client" check
  // still works when selection spans pages (selectedAssetIds outlives the
  // visible assets[]). Cleared when an id is deselected.
  const [selectedAssetClientIds, setSelectedAssetClientIds] = useState<Record<string, string>>({});

  useEffect(() => {
    setSelectedAssetClientIds((prev) => {
      const next: Record<string, string> = {};
      let changed = false;
      for (const id of selectedAssetIds) {
        const known = prev[id];
        const loaded = assets.find((asset) => asset.asset_id === id);
        const clientId = loaded?.client_id ?? known;
        if (clientId) next[id] = clientId;
        if (clientId !== known) changed = true;
      }
      if (!changed && Object.keys(prev).length === Object.keys(next).length) {
        return prev;
      }
      return next;
    });
  }, [assets, selectedAssetIds]);

  const singleClientSelectionId = useMemo(() => {
    if (selectedAssetIds.length === 0) return null;
    const known = selectedAssetIds.map((id) => selectedAssetClientIds[id]);
    if (known.some((id) => !id)) return null;
    const unique = new Set(known);
    return unique.size === 1 ? known[0] : null;
  }, [selectedAssetIds, selectedAssetClientIds]);
  const canBulkAssignSavedLocation = Boolean(singleClientSelectionId);
  // MSP-owned items may be lent across clients (A4); with any unloaded (other-page) selection, stay on client rules.
  const bulkSelectionIsMspOwned = useMemo(() => {
    if (selectedAssetIds.length === 0) return false;
    const byId = new Map(assets.map((asset) => [asset.asset_id, asset]));
    return selectedAssetIds.every((id) => byId.get(id)?.ownership === 'msp');
  }, [assets, selectedAssetIds]);

  const toggleSelectAll = useCallback(() => {
    setSelectedAssetIds(prev => {
      if (isAllSelected) {
        return [];
      }
      const ids = new Set(prev);
      assets.forEach(asset => ids.add(asset.asset_id));
      return Array.from(ids);
    });
  }, [assets, isAllSelected]);

  const handleTableSortChange = useCallback((columnId: string, direction: 'asc' | 'desc') => {
    if (columnId === sortBy && direction === sortDirection) {
      return;
    }
    setSortBy(columnId);
    setSortDirection(direction);
  }, [sortBy, sortDirection]);

  // The list's URL-visible state. Search uses the debounced values, like the fetch.
  const liveListState = useMemo<AssetListUrlState>(() => ({
    search: debouncedSearchTerm,
    sourceId: debouncedSourceIdFilter,
    statuses: statusFilters,
    types: typeFilters,
    clientIds: clientFilters,
    agentStatuses: agentStatusFilters,
    rmmManaged: rmmManagedFilter,
    group: groupFilter,
    ownership: ownershipFilter,
    inCustody: inCustodyFilter,
    audit: auditFilter,
    holderKind: holderKindFilter,
    overdue: overdueFilter,
    acceptance: acceptanceFilter,
    sortBy,
    sortDirection,
    pageSize,
    page: currentPage,
  }), [
    acceptanceFilter, agentStatusFilters, auditFilter, clientFilters, currentPage, debouncedSearchTerm,
    debouncedSourceIdFilter, groupFilter, holderKindFilter, inCustodyFilter, overdueFilter, ownershipFilter,
    pageSize, rmmManagedFilter, sortBy, sortDirection, statusFilters, typeFilters,
  ]);
  liveListStateRef.current = liveListState;

  // The single writer of the list's address bar (filters, sort, paging and `?view=`).
  // replaceState with null state, like the list-views hook: no router push or refresh.
  const updateAssetsUrl = useCallback((state: AssetListUrlState, viewId?: string | null) => {
    if (typeof window === 'undefined') return;
    const search = buildAssetListSearch(window.location.search, state, { checkoutEnabled, viewId });
    const next = `${window.location.pathname}${search}${window.location.hash}`;
    const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (next !== current) {
      window.history.replaceState(null, '', next);
    }
  }, [checkoutEnabled]);

  useEffect(() => {
    updateAssetsUrl(liveListState);
  }, [liveListState, updateAssetsUrl]);

  // Back/forward and bfcache restores: the address bar is the source of truth.
  useEffect(() => {
    const applyLocationState = () => {
      const parsed = parseAssetListFilters(window.location.search, { checkoutEnabled });
      // Keep the restored page: the key is already "settled" on this query.
      lastAssetsQueryKeyRef.current = assetListQueryKey(parsed, { checkoutEnabled });
      setSearchTerm(parsed.search);
      setDebouncedSearchTerm(parsed.search);
      setSourceIdFilter(parsed.sourceId);
      setDebouncedSourceIdFilter(parsed.sourceId);
      setStatusFilters(parsed.statuses);
      setTypeFilters(parsed.types);
      setClientFilters(parsed.clientIds);
      setAgentStatusFilters(parsed.agentStatuses);
      setRmmManagedFilter(parsed.rmmManaged);
      setGroupFilter(parsed.group);
      setOwnershipFilter(parsed.ownership);
      setInCustodyFilter(parsed.inCustody);
      setAuditFilter(parsed.audit);
      setHolderKindFilter(parsed.holderKind);
      setOverdueFilter(parsed.overdue);
      setAcceptanceFilter(parsed.acceptance);
      setSortBy(parsed.sortBy);
      setSortDirection(parsed.sortDirection);
      setPageSize(parsed.pageSize);
      setCurrentPage(parsed.page);
    };
    const onPopState = () => applyLocationState();
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) applyLocationState();
    };
    window.addEventListener('popstate', onPopState);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      window.removeEventListener('popstate', onPopState);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [checkoutEnabled]);

  const getAssetListParams = useCallback(
    (overrides: Partial<AssetQueryParams> = {}): AssetQueryParams =>
      buildAssetQueryParams(liveListState, overrides, { checkoutEnabled }),
    [checkoutEnabled, liveListState],
  );

  const preparePrintAssets = useCallback(async () => {
    const selectedAssetSet = new Set(selectedAssetIds);

    if (selectedAssetIds.length > 0) {
      const loadedSelectedAssets = assets.filter((asset) => selectedAssetSet.has(asset.asset_id));

      if (loadedSelectedAssets.length === selectedAssetIds.length) {
        setPrintAssets(loadedSelectedAssets);
        return;
      }
    }

    const response = unwrapAssetActionResult(await listAssets(getAssetListParams({
      page: 1,
      limit: Math.max(totalAssets, pageSize, ASSETS_PRINT_PAGE_SIZE),
    })));

    setPrintAssets(selectedAssetIds.length > 0
      ? response.assets.filter((asset) => selectedAssetSet.has(asset.asset_id))
      : response.assets);
  }, [assets, getAssetListParams, pageSize, selectedAssetIds, totalAssets]);

  const assetsQueryKey = useMemo(
    () => assetListQueryKey(liveListState, { checkoutEnabled }),
    [checkoutEnabled, liveListState],
  );

  useEffect(() => {
    const signature = `${assetsQueryKey}|${currentPage}|${refreshCounter}`;
    if (ssrFetchSignatureRef.current === undefined) {
      // First run after SSR: the server's query is the baseline, so neither a
      // page reset nor a fetch is due.
      ssrFetchSignatureRef.current = signature;
      lastAssetsQueryKeyRef.current = assetsQueryKey;
    }
    const queryChanged = assetsQueryKey !== lastAssetsQueryKeyRef.current;
    if (queryChanged) {
      lastAssetsQueryKeyRef.current = assetsQueryKey;
      if (currentPage !== 1) {
        setCurrentPage(1);
        return;
      }
    }

    // The server already fetched exactly this query/page: keep its rows instead of
    // fetching them again on mount. Only until the first real fetch has happened.
    if (ssrFetchSignatureRef.current === signature) {
      return;
    }
    ssrFetchSignatureRef.current = null;

    const requestId = lastAssetsRequestIdRef.current + 1;
    lastAssetsRequestIdRef.current = requestId;

    setAssetsLoading(true);
    (async () => {
      try {
          const response = unwrapAssetActionResult(await listAssets(getAssetListParams({
            page: currentPage,
            limit: pageSize,
          })));

        if (lastAssetsRequestIdRef.current !== requestId) {
          return;
        }

        setAssets(response.assets);
        setTotalAssets(response.total);
        setAssetTypeCounts(response.asset_type_counts);
      } catch (error) {
        if (lastAssetsRequestIdRef.current !== requestId) {
          return;
        }
        console.error('Error fetching assets:', error);
      } finally {
        if (lastAssetsRequestIdRef.current === requestId) {
          setAssetsLoading(false);
        }
      }
    })();
  }, [
    agentStatusFilters,
    assetsQueryKey,
    currentPage,
    clientFilters,
    debouncedSearchTerm,
    debouncedSourceIdFilter,
    getAssetListParams,
    pageSize,
    rmmManagedFilter,
    sortBy,
    sortDirection,
    statusFilters,
    typeFilters,
    refreshCounter,
  ]);

  const handleAssetAdded = useCallback(() => {
    refreshAssets();
  }, [refreshAssets]);

  const toggleFilterValue = (values: string[], value: string, setter: (next: string[]) => void) => {
    setter(values.includes(value) ? values.filter(v => v !== value) : [...values, value]);
  };

  const clearFilters = () => {
    setSearchTerm('');
    setSourceIdFilter('');
    setStatusFilters([]);
    setTypeFilters([]);
    setClientFilters([]);
    setAgentStatusFilters([]);
    setRmmManagedFilter([]);
    setOwnershipFilter('');
    setInCustodyFilter('');
    setAuditFilter('');
    setHolderKindFilter('');
    setOverdueFilter('');
    setAcceptanceFilter('');
  };

  const bulkLocationOptions = useMemo<SelectOption[]>(() => (
    bulkLocations.map((location) => ({
      value: location.location_id,
      label: location.location_name || formatClientLocation(location),
    }))
  ), [bulkLocations]);

  useEffect(() => {
    if (!isBulkLocationOpen || !singleClientSelectionId) {
      setBulkLocations([]);
      setBulkLocationId('');
      return;
    }

    // Reset before fetching so a stale id from a different client (kept after
    // close/reopen with new selection) can't be submitted while loading.
    setBulkLocationId('');
    let isMounted = true;
    setBulkLocationsLoading(true);
    (async () => {
      try {
        const locations = await getClientLocationsForAssets(singleClientSelectionId);
        if (!isMounted) return;
        setBulkLocations(locations);
        setBulkLocationId(locations[0]?.location_id ?? '');
      } catch (error) {
        console.error('Failed to load locations for bulk asset action:', error);
        if (isMounted) {
          setBulkLocations([]);
          setBulkLocationId('');
        }
      } finally {
        if (isMounted) {
          setBulkLocationsLoading(false);
        }
      }
    })();

    return () => {
      isMounted = false;
    };
  }, [isBulkLocationOpen, singleClientSelectionId]);

  const summarizeBulkResult = useCallback((action: string, succeeded: number, failed: number) => {
    if (failed > 0) {
      toast.error(t('assetDashboardClient.bulk.partialFailure', {
        defaultValue: '{{action}} completed for {{succeeded}} asset(s); {{failed}} failed.',
        action,
        succeeded,
        failed,
      }));
      return;
    }

    toast.success(t('assetDashboardClient.bulk.success', {
      defaultValue: '{{action}} completed for {{count}} asset(s).',
      action,
      count: succeeded,
    }));
  }, [t]);

  const removeSucceededSelections = useCallback((results: Array<{ asset_id: string; success: boolean }>) => {
    const succeededIds = new Set(results.filter((result) => result.success).map((result) => result.asset_id));
    if (succeededIds.size === 0) return;
    setSelectedAssetIds((current) => current.filter((id) => !succeededIds.has(id)));
  }, []);

  const handleBulkStatusUpdate = useCallback(async () => {
    setBulkActionLoading(true);
    try {
      const response = unwrapAssetActionResult(await bulkUpdateAssets(selectedAssetIds, { status: bulkStatusValue }));
      summarizeBulkResult(
        t('assetDashboardClient.bulk.actions.updateStatus', { defaultValue: 'Status update' }),
        response.succeeded,
        response.failed
      );
      removeSucceededSelections(response.results);
      setIsBulkStatusOpen(false);
      refreshAssets();
    } catch (error) {
      console.error('Failed to bulk update asset status:', error);
      toast.error(t('assetDashboardClient.bulk.errors.updateStatusFailed', {
        defaultValue: 'Unable to update selected assets.'
      }));
    } finally {
      setBulkActionLoading(false);
    }
  }, [bulkStatusValue, refreshAssets, removeSucceededSelections, selectedAssetIds, summarizeBulkResult, t]);

  const handleBulkLocationUpdate = useCallback(async () => {
    setBulkActionLoading(true);
    try {
      const payload =
        bulkLocationMode === 'saved'
          ? { location_id: bulkLocationId }
          : bulkLocationMode === 'clear'
            ? { location_id: null, location: '' }
            : { location_id: null, location: bulkCustomLocation.trim() };

      const response = unwrapAssetActionResult(await bulkUpdateAssets(selectedAssetIds, payload));
      summarizeBulkResult(
        t('assetDashboardClient.bulk.actions.updateLocation', { defaultValue: 'Location update' }),
        response.succeeded,
        response.failed
      );
      removeSucceededSelections(response.results);
      setIsBulkLocationOpen(false);
      refreshAssets();
    } catch (error) {
      console.error('Failed to bulk update asset location:', error);
      toast.error(t('assetDashboardClient.bulk.errors.updateLocationFailed', {
        defaultValue: 'Unable to update selected asset locations.'
      }));
    } finally {
      setBulkActionLoading(false);
    }
  }, [bulkCustomLocation, bulkLocationId, bulkLocationMode, refreshAssets, removeSucceededSelections, selectedAssetIds, summarizeBulkResult, t]);

  useEffect(() => {
    if (!isBulkAssignOpen || !singleClientSelectionId) {
      setBulkContacts([]);
      return;
    }
    let mounted = true;
    void (async () => {
      try {
        const list = await getClientContactsForAssets(singleClientSelectionId, null);
        if (mounted) setBulkContacts(list);
      } catch (error) {
        console.error('Failed to load client contacts for bulk assign:', error);
      }
    })();
    return () => {
      mounted = false;
    };
  }, [isBulkAssignOpen, singleClientSelectionId]);

  useEffect(() => {
    const clientId = singleClientSelectionId ?? (clientFilters.length === 1 ? clientFilters[0] : null);
    if (!clientId) {
      setClientGroups([]);
      return;
    }
    let mounted = true;
    void (async () => {
      const result = await listAssetGroups(clientId);
      if (mounted && Array.isArray(result)) setClientGroups(result);
    })();
    return () => {
      mounted = false;
    };
  }, [singleClientSelectionId, clientFilters, isBulkGroupOpen]);

  // The group select only renders while a client is in scope. Without this a
  // filter picked and then orphaned by clearing the selection kept filtering
  // the list from a control nobody could see.
  useEffect(() => {
    if (groupFilter && !clientGroups.some((group) => group.group_id === groupFilter)) {
      setGroupFilter('');
    }
  }, [clientGroups, groupFilter]);

  /** The kind the bulk dialog would put the selection into. */
  const bulkTargetKind: AssetGroupKind = bulkGroupId
    ? clientGroups.find((group) => group.group_id === bulkGroupId)?.kind ?? 'bundle'
    : newGroupKind;

  const applyBulkAddToGroup = useCallback(async () => {
    if (!singleClientSelectionId) return;
    setBulkActionLoading(true);
    try {
      // Creating the group and filling it is one call, so a failure to add
      // the assets cannot leave an empty group behind.
      const result = bulkGroupId
        ? await addAssetsToGroup(bulkGroupId, selectedAssetIds)
        : await createAssetGroup({
            clientId: singleClientSelectionId,
            name: newGroupName,
            kind: newGroupKind,
            assetIds: selectedAssetIds,
          });

      if (isAssetActionError(result)) {
        toast.error(assetActionErrorMessage(result));
        return;
      }
      if (!result || !('group_id' in result)) {
        toast.error(t('assetGroups.errors.addFailed', { defaultValue: 'Unable to add the selected assets.' }));
        return;
      }
      setIsBulkGroupOpen(false);
      setConfirmBulkWorkspace(false);
      setBulkGroupId('');
      setNewGroupName('');
      setSelectedAssetIds([]);
      refreshAssets();
    } finally {
      setBulkActionLoading(false);
    }
  }, [bulkGroupId, newGroupKind, newGroupName, refreshAssets, selectedAssetIds, singleClientSelectionId, t]);

  const handleBulkAddToGroup = useCallback(async () => {
    // FR-E4: a shared workspace clears the assignee of everything it takes
    // in. The drawer asks first; doing it silently from the list did not.
    const assignedCount = assets
      .filter((asset) => selectedAssetIds.includes(asset.asset_id) && asset.contact_name_id)
      .length;
    if (bulkTargetKind === 'shared_workspace' && assignedCount > 0) {
      setConfirmBulkWorkspace(true);
      return;
    }
    await applyBulkAddToGroup();
  }, [applyBulkAddToGroup, assets, bulkTargetKind, selectedAssetIds]);

  const handleBulkAssignContact = useCallback(async (contactId: string | null) => {
    setBulkActionLoading(true);
    try {
      const response = unwrapAssetActionResult(await bulkUpdateAssets(selectedAssetIds, { contact_name_id: contactId }));
      summarizeBulkResult(
        t('assetDashboardClient.bulk.actions.assignContact', { defaultValue: 'Assignment' }),
        response.succeeded,
        response.failed
      );
      removeSucceededSelections(response.results);
      setIsBulkAssignOpen(false);
      refreshAssets();
    } catch (error) {
      console.error('Failed to bulk assign assets:', error);
      toast.error(t('assetDashboardClient.bulk.errors.assignFailed', {
        defaultValue: 'Unable to assign selected assets.'
      }));
    } finally {
      setBulkActionLoading(false);
    }
  }, [refreshAssets, removeSucceededSelections, selectedAssetIds, summarizeBulkResult, t]);

  // S36 / F023 (flag on): bulk Check out / Check in go through the checkout engine one asset at a time on the
  // server (bulkCheckOutAssets / bulkCheckInAssets), so each asset keeps the single-asset permission and rule checks
  // and a refused asset only counts as a failure. Failed assets stay selected.
  const handleBulkCheckOut = useCallback(async ({ holder, expectedCheckinAt, note }: CheckOutConfirmPayload) => {
    setBulkActionLoading(true);
    try {
      const response = unwrapAssetActionResult(await bulkCheckOutAssets(
        selectedAssetIds,
        holder,
        { expectedCheckinAt, note, source: 'manual' },
      ));
      summarizeBulkResult(
        t('assetDashboardClient.bulk.actions.checkOut', { defaultValue: 'Check out' }),
        response.succeeded,
        response.failed,
      );
      removeSucceededSelections(response.results);
      refreshAssets();
    } catch (error) {
      console.error('Failed to bulk check out assets:', error);
      throw new Error(t('assetDashboardClient.bulk.errors.checkOutFailed', {
        defaultValue: 'Unable to check out selected assets.',
      }));
    } finally {
      setBulkActionLoading(false);
    }
  }, [refreshAssets, removeSucceededSelections, selectedAssetIds, summarizeBulkResult, t]);

  const handleBulkCheckIn = useCallback(async () => {
    setBulkActionLoading(true);
    try {
      const response = unwrapAssetActionResult(await bulkCheckInAssets(selectedAssetIds));
      if (response.succeeded === 0 && response.failed === 0) {
        toast.error(t('assetDashboardClient.bulk.checkInNoneOpen', {
          defaultValue: 'None of the selected assets are checked out.',
        }));
      } else {
        summarizeBulkResult(
          t('assetDashboardClient.bulk.actions.checkIn', { defaultValue: 'Check in' }),
          response.succeeded,
          response.failed,
        );
      }
      removeSucceededSelections(response.results);
      setIsBulkCheckInOpen(false);
      refreshAssets();
    } catch (error) {
      console.error('Failed to bulk check in assets:', error);
      toast.error(t('assetDashboardClient.bulk.errors.checkInFailed', {
        defaultValue: 'Unable to check in selected assets.',
      }));
    } finally {
      setBulkActionLoading(false);
    }
  }, [refreshAssets, removeSucceededSelections, selectedAssetIds, summarizeBulkResult, t]);

  const handleBulkDelete = useCallback(async () => {
    setBulkActionLoading(true);
    try {
      const response = unwrapAssetActionResult(await bulkDeleteAssets(selectedAssetIds));
      summarizeBulkResult(
        t('assetDashboardClient.bulk.actions.deleteAssets', { defaultValue: 'Delete' }),
        response.succeeded,
        response.failed
      );
      removeSucceededSelections(response.results);
      setIsBulkDeleteOpen(false);
      refreshAssets();
    } catch (error) {
      console.error('Failed to bulk delete assets:', error);
      toast.error(t('assetDashboardClient.bulk.errors.deleteFailed', {
        defaultValue: 'Unable to delete selected assets.'
      }));
    } finally {
      setBulkActionLoading(false);
    }
  }, [refreshAssets, removeSucceededSelections, selectedAssetIds, summarizeBulkResult, t]);

  const getAssetTypeIcon = useCallback((type: string) => {
    const iconProps = { className: 'h-4 w-4 text-gray-600' };
    switch (type.toLowerCase()) {
      case 'workstation':
        return <Monitor {...iconProps} />;
      case 'server':
        return <Server {...iconProps} />;
      case 'mobile_device':
        return <Smartphone {...iconProps} />;
      case 'printer':
        return <Printer {...iconProps} />;
      case 'network_device':
        return <Network {...iconProps} />;
      default: {
        const customIcon = customAssetTypes.find((entry) => entry.slug === type)?.icon;
        if (customIcon) {
          const CustomIcon = getIconComponent(customIcon);
          return <CustomIcon {...iconProps} />;
        }
        return <Boxes {...iconProps} />;
      }
    }
  }, [customAssetTypes]);

  const renderAssetDetails = useCallback((asset: Asset): string => {
    if (asset.workstation) {
      return `${asset.workstation.os_type} - ${asset.workstation.cpu_model} - ${asset.workstation.ram_gb != null ? `${asset.workstation.ram_gb}GB RAM` : t('assetDetailDrawer.typeDetails.notProvided', { defaultValue: 'Not provided' })}`;
    }
    if (asset.network_device) {
      return `${asset.network_device.device_type} - ${asset.network_device.management_ip || t('assetDashboardClient.details.noIp', { defaultValue: 'No IP' })}`;
    }
    if (asset.server) {
      return `${asset.server.os_type} - ${asset.server.cpu_model} - ${asset.server.ram_gb != null ? `${asset.server.ram_gb}GB RAM` : t('assetDetailDrawer.typeDetails.notProvided', { defaultValue: 'Not provided' })}`;
    }
    if (asset.mobile_device) {
      return `${asset.mobile_device.os_type} - ${asset.mobile_device.model}`;
    }
    if (asset.printer) {
      return `${asset.printer.model} - ${asset.printer.is_network_printer ? t('assetDashboardClient.details.network', { defaultValue: 'Network' }) : t('assetDashboardClient.details.local', { defaultValue: 'Local' })}`;
    }
    return t('assetDashboardClient.details.noDetails', { defaultValue: 'No details available' });
  }, [t]);

  // F021: the filter list and the bulk dialog read the tenant's
  // asset_statuses registry instead of three hardcoded slugs.
  // One reading of a slug across every surface: the registry label wins and
  // only an untouched builtin is translated, so a renamed status reads the
  // same here, in the drawer and on the details page.
  const getAssetStatusLabel = useCallback(
    (status: string) => assetStatusLabel(t, status, assetStatuses),
    [assetStatuses, t]
  );

  const statusFilterOptions = useMemo(
    () => buildAssetStatusOptions(assetStatuses, t),
    [assetStatuses, t]
  );

  const getAssetTypeLabel = useCallback((type: string) => {
    // Built-ins keep their existing i18n labels; custom slugs resolve to the
    // registry name; unknown slugs keep the historical title-cased fallback.
    if (isBuiltinAssetTypeSlug(type)) {
      return t(`assetDashboardClient.types.${type}`, {
        defaultValue: fallbackAssetTypeLabel(type)
      });
    }
    return resolveAssetTypeLabel(assetTypeEntries, type);
  }, [assetTypeEntries, t]);

  const getAgentStatusLabel = useFormatRmmAgentStatus();
  const agentStatusOptions = useRmmAgentStatusOptions();

  const toggleColumn = useCallback((key: ColumnKey) => {
    setVisibleColumnIds(prev => {
      if (prev.includes(key)) {
        if (prev.length === 3) {
          return prev; // keep minimum columns visible
        }
        return prev.filter(id => id !== key);
      }
      return [...prev, key];
    });
  }, []);

  const custodyBadges = useCustodyBadges(useMemo(() => assets.map((a) => a.asset_id), [assets]));
  const rmaBadges = useRmaBadges(useMemo(() => assets.map((a) => a.asset_id), [assets]));

  const baseColumnLibrary: Record<ColumnKey, ColumnDefinition<Asset>> = useMemo(() => ({
    select: {
      dataIndex: 'select',
      title: (
        <div
          onClick={(event) => event.stopPropagation()}
          onMouseDown={(event) => event.stopPropagation()}
        >
          <Checkbox
            id="asset-select-all"
            checked={isAllSelected}
            onChange={toggleSelectAll}
            aria-label={t('assetDashboardClient.selection.selectAllVisibleAssets', {
              defaultValue: 'Select all visible assets'
            })}
            className="m-0"
            indeterminate={isIndeterminate}
            skipRegistration
          />
        </div>
      ),
      sortable: false,
      render: (_: unknown, record: Asset) => {
        const isChecked = rangeSelect.isSelected(record.asset_id);
        return (
          <div
            className="absolute inset-0 flex items-center justify-center cursor-pointer outline-none focus:outline-none focus-visible:outline-none focus-visible:ring-0"
            onClick={(event) => {
              event.stopPropagation();
              rangeSelect.handleSelect(record.asset_id, {
                shiftKey: event.shiftKey,
                selected: !isChecked,
                preventDefault: () => event.preventDefault(),
              });
              event.preventDefault();
            }}
            onMouseDown={(event) => event.stopPropagation()}
          >
            <Checkbox
              id={`asset-select-${record.asset_id}`}
              checked={isChecked}
              onClick={(event: React.MouseEvent<HTMLInputElement>) => {
                event.stopPropagation();
                rangeSelect.handleSelect(record.asset_id, {
                  shiftKey: event.shiftKey,
                  selected: !isChecked,
                  preventDefault: () => event.preventDefault(),
                });
                event.preventDefault();
              }}
              onChange={() => { /* controlled via onClick for shift-range support */ }}
              aria-label={t('assetDashboardClient.selection.selectAsset', {
                defaultValue: 'Select asset {{name}}',
                name: record.name
              })}
              className="m-0 pointer-events-none"
              skipRegistration
            />
          </div>
        );
      },
      width: '4%',
      headerClassName: 'text-center px-4',
      cellClassName: 'relative text-center px-4'
    },
    name: {
      dataIndex: 'name',
      title: t('assetDashboardClient.table.name', { defaultValue: 'Name' }),
      render: (_value: unknown, record: Asset) => (
        <div className="max-w-[240px] truncate" title={record.name}>
          <button
            type="button"
            className="font-medium text-primary-600 hover:text-primary-700 hover:underline transition-colors block w-full truncate text-left"
            onClick={(event) => {
              if (event.metaKey || event.ctrlKey) {
                event.preventDefault();
                openAssetRecordPage(record.asset_id, { newTab: true });
                return;
              }

              event.preventDefault();
              openAssetRecordPage(record.asset_id);
            }}
            onAuxClick={(event) => {
              if (event.button === 1) {
                event.preventDefault();
                openAssetRecordPage(record.asset_id, { newTab: true });
              }
            }}
          >
            <span className="truncate block">{record.name}</span>
          </button>
          <AssetIdentityMeta
            asset={record}
            typeLabel={getAssetTypeLabel(record.asset_type)}
            typeIcon={getAssetTypeIcon(record.asset_type)}
          />
          <CustodyBadge id={`asset-custody-badge-${record.asset_id}`} badge={custodyBadges.get(record.asset_id)} />
          <RmaBadge id={`asset-rma-badge-${record.asset_id}`} badge={rmaBadges.get(record.asset_id)} />
        </div>
      )
    },
    agent: {
      dataIndex: 'agent_status',
      title: t('assetDashboardClient.table.agent', { defaultValue: 'Agent' }),
      render: (_: unknown, record: Asset) => <AssetAgentCell asset={record} now={Date.now()} />
    },
    patching: {
      dataIndex: 'patching',
      title: t('assetDashboardClient.table.patching', { defaultValue: 'Patching' }),
      sortable: false,
      render: (_: unknown, record: Asset) => <AssetPatchingCell asset={record} now={Date.now()} />
    },
    coverage: {
      dataIndex: 'coverage',
      title: t('assetDashboardClient.table.coverage', { defaultValue: 'Coverage' }),
      sortable: false,
      render: (_: unknown, record: Asset) => (
        <AssetCoverageCell asset={record} now={Date.now()} statuses={assetStatuses} />
      )
    },
    asset_tag: {
      dataIndex: 'asset_tag',
      title: t('assetDashboardClient.table.tag', { defaultValue: 'Tag' }),
      render: (value: unknown) => (
        <span className="font-mono text-sm text-gray-600">{value as string}</span>
      )
    },
    asset_type: {
      dataIndex: 'asset_type',
      title: t('assetDashboardClient.table.type', { defaultValue: 'Type' }),
      render: (value: string) => (
        <div className="flex items-center gap-2">
          <div className="p-1.5 bg-gray-50 rounded-lg border border-gray-100">
            {getAssetTypeIcon(value)}
          </div>
          <span className="text-sm font-medium text-gray-700">
            {getAssetTypeLabel(value)}
          </span>
        </div>
      )
    },
    details: {
      dataIndex: 'details',
      title: t('assetDashboardClient.table.details', { defaultValue: 'Details' }),
      sortable: false,
      render: (_: unknown, record: Asset) => (
        <span className="text-sm text-gray-600">{renderAssetDetails(record)}</span>
      )
    },
    status: {
      dataIndex: 'status',
      title: t('assetDashboardClient.table.status', { defaultValue: 'Status' }),
      render: (value: unknown) => {
        const status = value as string;
        // F021: the badge tone follows the registry's lifecycle kind, so a
        // tenant's custom "In use" reads as deployed and "Retired" does not.
        const kind = assetStatuses?.find((candidate: AssetStatus) => candidate.slug === status)?.kind
          ?? (status === 'active' ? 'deployable' : status === 'inactive' ? 'undeployable' : 'pending');
        const badge = STATUS_KIND_BADGE[kind] ?? STATUS_KIND_BADGE.undeployable;
        return (
          <span className={`inline-flex items-center px-2.5 py-1 rounded-full text-xs font-semibold ${badge.pill}`}>
            <span className={`w-1.5 h-1.5 rounded-full mr-1.5 ${badge.dot}`}></span>
            {getAssetStatusLabel(status)}
          </span>
        );
      }
    },
    agent_status: {
      dataIndex: 'agent_status',
      title: t('assetDashboardClient.table.agent', { defaultValue: 'Agent' }),
      render: (_: unknown, record: Asset) => {
        // Only show for RMM-managed assets
        if (!record.rmm_provider || !record.rmm_device_id) {
          return <span className="text-xs text-gray-400">{t('common.states.none', { defaultValue: 'None' })}</span>;
        }
        return <RmmStatusIndicator asset={record} size="sm" />;
      }
    },
    client_name: {
      dataIndex: 'client_name',
      title: t('assetDashboardClient.table.client', { defaultValue: 'Client' }),
      render: (_: unknown, record: Asset) => {
        const name = record.client?.client_name || t('assetDashboardClient.details.unassigned', { defaultValue: 'Unassigned' });
        const logoUrl = record.client_id ? (record.client?.client_logo_url ?? null) : null;
        if (record.client_id && clientDrawer) {
          return (
            <ClientNameCell clientId={record.client_id} clientName={name} logoUrl={logoUrl}>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  clientDrawer.openClientDrawer(record.client_id);
                }}
                className="text-sm font-medium text-blue-500 hover:underline text-left bg-transparent border-none p-0 truncate"
              >
                {name}
              </button>
            </ClientNameCell>
          );
        }
        return <ClientNameCell clientId={record.client_id} clientName={name} logoUrl={logoUrl} />;
      }
    },
    contact_name: {
      dataIndex: 'contact_name',
      title: t('assetDashboardClient.table.assignedTo', { defaultValue: 'Assigned to' }),
      render: (value: unknown) => (
        <span className="text-sm font-medium text-gray-700">{(value as string) || t('common.states.none', { defaultValue: 'None' })}</span>
      )
    },
    // S36 (asset-checkout flag): replaces contact_name. Held by shows the holder chip for every kind and, for an
    // asset holder, the effective contact the engine keeps on assets.contact_name_id/contact_name (A5).
    held_by: {
      dataIndex: 'held_by',
      title: t('assetDashboardClient.table.heldBy', { defaultValue: 'Held by' }),
      sortable: false,
      render: (_: unknown, record: Asset) => {
        if (!record.holder_kind || !record.holder_id) {
          return <span className="text-sm text-[rgb(var(--color-text-500))]">{t('common.states.none', { defaultValue: 'None' })}</span>;
        }
        const acceptanceState = record.open_checkout?.acceptance_state;
        const acceptanceVariant = acceptanceState ? acceptanceBadgeVariant(acceptanceState) : null;
        return (
          <div className="flex min-w-0 flex-col gap-0.5" data-testid={`asset-held-by-${record.asset_id}`}>
            <CheckoutHolderChip
              id={`asset-held-by-chip-${record.asset_id}`}
              holderKind={record.holder_kind}
              holderId={record.holder_id}
              holderName={record.holder_name}
              holderClientId={record.holder_client_id}
            />
            {record.holder_kind === 'asset' && record.contact_name ? (
              <span className="truncate text-xs text-[rgb(var(--color-text-500))]">
                {t('assetDashboardClient.table.heldVia', {
                  defaultValue: 'Effective contact: {{name}}',
                  name: record.contact_name,
                })}
              </span>
            ) : null}
            {acceptanceState && acceptanceVariant ? (
              <Badge variant={acceptanceVariant} className="w-fit">
                {acceptanceStateLabel(t, acceptanceState)}
              </Badge>
            ) : null}
          </div>
        );
      },
    },
    due: {
      dataIndex: 'due',
      title: t('assetDashboardClient.table.due', { defaultValue: 'Due' }),
      sortable: false,
      render: (_: unknown, record: Asset) => {
        const checkout = record.open_checkout;
        const due = checkout ? formatExpectedCheckinDate(checkout.expected_checkin_at) : null;
        if (!due) {
          return <span className="text-sm text-[rgb(var(--color-text-500))]">{t('assetDashboardClient.table.noDueDate', { defaultValue: '—' })}</span>;
        }
        return (
          <div className="flex flex-wrap items-center gap-1.5" data-testid={`asset-due-${record.asset_id}`}>
            <span className={`text-sm ${checkout?.is_overdue ? 'font-medium text-[rgb(var(--badge-error-text))]' : 'text-[rgb(var(--color-text-700))]'}`}>{due}</span>
            {checkout?.is_overdue ? (
              <Badge variant="error" id={`asset-overdue-badge-${record.asset_id}`}>
                {t('assetDashboardClient.table.overdue', { defaultValue: 'Overdue' })}
              </Badge>
            ) : null}
          </div>
        );
      },
    },
    group: {
      dataIndex: 'group',
      title: t('assetDashboardClient.table.group', { defaultValue: 'Group' }),
      sortable: false,
      render: (_: unknown, record: Asset) => (
        <span className="text-sm font-medium text-gray-700">
          {record.group?.name || t('common.states.none', { defaultValue: 'None' })}
        </span>
      )
    },
    import_source: {
      dataIndex: 'import_source',
      title: t('assetDashboardClient.table.importSource', { defaultValue: 'Import source' }),
      sortable: false,
      render: (_: unknown, record: Asset) => {
        const sources = record.import_sources ?? [];
        if (sources.length === 0) {
          return (
            <span className="text-xs text-[rgb(var(--color-text-400))]">
              {t('common.states.none', { defaultValue: 'None' })}
            </span>
          );
        }
        const primary = sources[0];
        const systemLabel = primary.source_system_label
          || formatImportSourceSystem(primary.source_system, primary.namespace);
        return (
          <div className="flex flex-col gap-0.5 min-w-0">
            <div className="flex items-baseline gap-1.5 min-w-0">
              {systemLabel ? (
                <span className="text-sm font-medium text-[rgb(var(--color-text-700))] truncate">
                  {systemLabel}
                </span>
              ) : null}
              <span className="font-mono text-xs text-[rgb(var(--color-text-500))] flex-shrink-0">
                {primary.source_id}
              </span>
            </div>
            {sources.length > 1 ? (
              <span className="text-xs text-[rgb(var(--color-text-400))]">
                {t('assetDashboardClient.table.moreImportSources', {
                  defaultValue: '+{{count}} more',
                  count: sources.length - 1,
                })}
              </span>
            ) : null}
          </div>
        );
      }
    },
    manufacturer: {
      dataIndex: 'manufacturer',
      title: t('assetDashboardClient.table.manufacturer', { defaultValue: 'Manufacturer' }),
      render: (value: unknown) => (
        <span className="text-sm font-medium text-gray-700">{(value as string) || t('common.states.none', { defaultValue: 'None' })}</span>
      )
    },
    model: {
      dataIndex: 'model',
      title: t('assetDashboardClient.table.model', { defaultValue: 'Model' }),
      render: (value: unknown) => (
        <span className="text-sm font-medium text-gray-700">{(value as string) || t('common.states.none', { defaultValue: 'None' })}</span>
      )
    },
    location: {
      dataIndex: 'location',
      title: t('assetDashboardClient.table.location', { defaultValue: 'Location' }),
      render: (value: unknown) => (
        <span className="text-sm font-medium text-gray-700">{(value as string) || t('common.states.none', { defaultValue: 'None' })}</span>
      )
    },
    actions: {
      dataIndex: 'actions',
      title: t('assetDashboardClient.table.actions', { defaultValue: 'Actions' }),
      sortable: false,
      render: (_: unknown, record: Asset) => (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              id={`asset-${record.asset_id}-actions-menu`}
              variant="ghost"
              size="icon"
              className="h-8 w-8"
              aria-label={t('assetDashboardClient.actions.openActionsForAsset', {
                defaultValue: 'Open actions for asset {{name}}',
                name: record.name
              })}
              onClick={(event) => event.stopPropagation()}
              onKeyDown={(event) => event.stopPropagation()}
            >
              <MoreVertical className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-48">
            <DropdownMenuItem
              id={`view-asset-${record.asset_id}`}
              onSelect={() => {
                if (typeof window !== 'undefined') {
                  window.location.assign(assetDetailHref(record.asset_id, { returnFilters: getReturnFilters() }));
                }
              }}
            >
              {t('assetDashboardClient.actions.viewDetails', { defaultValue: 'View details' })}
            </DropdownMenuItem>
            {canUpdate && (
              <DropdownMenuItem
                id={`edit-asset-${record.asset_id}`}
                onSelect={() => {
                  if (typeof window !== 'undefined') {
                    window.location.assign(assetDetailHref(record.asset_id, { edit: true, returnFilters: getReturnFilters() }));
                  }
                }}
              >
                {t('assetDashboardClient.actions.editAsset', { defaultValue: 'Edit asset' })}
              </DropdownMenuItem>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem
              id={`create-ticket-${record.asset_id}`}
              onSelect={() => setTicketDialogAsset(record)}
            >
              {t('assetDashboardClient.actions.createTicket', { defaultValue: 'Create ticket' })}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )
    }
  }), [
    t,
    isAllSelected,
    isIndeterminate,
    rangeSelect,
    toggleSelectAll,
    getAssetTypeIcon,
    renderAssetDetails,
    openAssetRecordPage,
    getReturnFilters,
    clientDrawer,
    getAssetStatusLabel,
    getAssetTypeLabel,
    assetStatuses,
    custodyBadges,
    rmaBadges,
  ]);

  // S36: flag on swaps Assigned to for Held by + Due; flag off leaves exactly today's column set and order.
  const columnLibrary = useMemo(() => Object.fromEntries(
    Object.entries(baseColumnLibrary).filter(([key]) => (
      checkoutEnabled ? key !== 'contact_name' : key !== 'held_by' && key !== 'due'
    )),
  ) as Record<ColumnKey, ColumnDefinition<Asset>>, [baseColumnLibrary, checkoutEnabled]);

  useEffect(() => {
    if (!checkoutEnabled) return;
    // Flag turned on: show Held by and Due by default, right after Client. DataTable's auto-fit hides columns from
    // the end of the order when space runs out, so this keeps them ahead of Location rather than first to go.
    setVisibleColumnIds((prev) => {
      if (prev.includes('held_by') && prev.includes('due')) return prev;
      const withoutHeld = prev.filter((key) => key !== 'held_by' && key !== 'due' && key !== 'contact_name');
      const anchor = ['client_name', 'name'].map((key) => withoutHeld.findIndex((column) => column === key)).find((index) => index !== -1);
      const actionsIndex = withoutHeld.indexOf('actions');
      const at = anchor !== undefined ? anchor + 1 : actionsIndex === -1 ? withoutHeld.length : actionsIndex;
      return [...withoutHeld.slice(0, at), 'held_by', 'due', ...withoutHeld.slice(at)];
    });
  }, [checkoutEnabled]);

  const columns: ColumnDefinition<Asset>[] = useMemo(() => {
    return visibleColumnIds.filter((key) => columnLibrary[key]).map((key) => columnLibrary[key]);
  }, [visibleColumnIds, columnLibrary]);

  // ── Named list views ──────────────────────────────────────────────────────
  const allColumnIds = useMemo(() => Object.keys(columnLibrary) as ColumnKey[], [columnLibrary]);

  const listViewLive = useMemo<AssetListLiveState>(() => ({
    filters: {
      statuses: statusFilters,
      types: typeFilters,
      clientIds: clientFilters,
      agentStatuses: agentStatusFilters,
      rmmManaged: rmmManagedFilter,
    },
    sort: { by: sortBy, direction: sortDirection },
    pageSize,
    columnSizing,
    ...assetColumnsToView(visibleColumnIds, allColumnIds),
  }), [
    statusFilters,
    typeFilters,
    clientFilters,
    agentStatusFilters,
    rmmManagedFilter,
    sortBy,
    sortDirection,
    pageSize,
    columnSizing,
    visibleColumnIds,
    allColumnIds,
  ]);

  const { searchClients } = useClientPickerSearch();
  const [verifiedClientIds, setVerifiedClientIds] = useState<ReadonlySet<string> | undefined>(undefined);
  const [savedViewClientsChecked, setSavedViewClientsChecked] = useState(false);
  const checkedClientIdsRef = useRef<Set<string>>(new Set());

  const assetListViewAdapter = useMemo(() => createAssetListViewAdapter({
    defaultPageSize: 10,
    defaultColumns: assetColumnsToView(DEFAULT_VISIBLE_ASSET_COLUMNS, allColumnIds),
    knownClientIds: verifiedClientIds,
  }), [allColumnIds, verifiedClientIds]);

  const handleListViewApply = useCallback((next: AssetListLiveState, meta: { viewId: string | null }) => {
    // A view replaces the whole filter set; search text is not part of it.
    setSearchTerm('');
    setDebouncedSearchTerm('');
    setSourceIdFilter('');
    setDebouncedSourceIdFilter('');
    setStatusFilters(next.filters.statuses ?? []);
    setTypeFilters(next.filters.types ?? []);
    setClientFilters(next.filters.clientIds ?? []);
    setAgentStatusFilters(next.filters.agentStatuses ?? []);
    setRmmManagedFilter(next.filters.rmmManaged ?? []);
    setSortBy(next.sort.by);
    setSortDirection(next.sort.direction);
    setPageSize(next.pageSize);
    setCurrentPage(1);
    setColumnSizing(next.columnSizing);
    setVisibleColumnIds(assetColumnsFromView(
      next.columnVisibility,
      next.columnOrder,
      allColumnIds,
      DEFAULT_VISIBLE_ASSET_COLUMNS,
    ));
    // `ownsUrl`: the filters and `?view=` go out in this one history write; the
    // hook does not write `view` itself.
    updateAssetsUrl({
      ...liveListStateRef.current,
      search: '',
      sourceId: '',
      statuses: next.filters.statuses ?? [],
      types: next.filters.types ?? [],
      clientIds: next.filters.clientIds ?? [],
      agentStatuses: next.filters.agentStatuses ?? [],
      rmmManaged: next.filters.rmmManaged ?? [],
      sortBy: next.sort.by,
      sortDirection: next.sort.direction,
      pageSize: next.pageSize,
      page: 1,
    }, meta.viewId);
  }, [allColumnIds, updateAssetsUrl]);

  const listViews = useListViews({
    adapter: assetListViewAdapter,
    live: listViewLive,
    onApply: handleListViewApply,
    ownsUrl: true,
    urlHasExplicitState: hasExplicitAssetListState(encodeAssetListFilters(seed, { checkoutEnabled: true })),
    // Hold off applying a view until the client ids it references are checked.
    ready: savedViewClientsChecked,
  });

  // Saved views reference clients by id. Validate only those ids (by id, on the
  // server) instead of loading the tenant's whole client table, so a view that
  // points at a deleted client still drops that filter.
  useEffect(() => {
    if (listViews.isLoading) return;
    const referenced = new Set<string>();
    listViews.views.forEach((view) => {
      (view.settings.filters?.clientIds ?? []).forEach((id) => referenced.add(id));
    });
    const unchecked = Array.from(referenced).filter((id) => !checkedClientIdsRef.current.has(id));
    if (unchecked.length === 0) {
      setSavedViewClientsChecked(true);
      return;
    }
    let cancelled = false;
    void (async () => {
      let existing: string[] | null = null;
      try {
        if (searchClients) {
          // searchClientsForPicker caps an `ids` lookup at 100 per call.
          existing = [];
          for (let i = 0; i < unchecked.length; i += 100) {
            const { clients } = await searchClients({ ids: unchecked.slice(i, i + 100) });
            existing.push(...clients.map((client) => client.client_id));
          }
        }
      } catch (error) {
        console.error('Error validating client ids referenced by saved views:', error);
        existing = null;
      }
      if (cancelled) return;
      // A failed check cannot validate, which must keep the reference, not drop it.
      const keep = existing ?? unchecked;
      unchecked.forEach((id) => checkedClientIdsRef.current.add(id));
      setVerifiedClientIds((prev) => new Set([...(prev ?? []), ...keep]));
      setSavedViewClientsChecked(true);
    })();
    return () => {
      cancelled = true;
    };
  }, [listViews.isLoading, listViews.views, searchClients]);

  // Names for the active client filter pills, looked up by id.
  const [clientFilterLabels, setClientFilterLabels] = useState<Record<string, string>>({});
  useEffect(() => {
    const missing = clientFilters.filter((id) => clientFilterLabels[id] === undefined);
    if (missing.length === 0) return;
    let cancelled = false;
    missing.forEach((id) => {
      void (async () => {
        try {
          const client = await getClientByIdForAssets(id);
          // Keyed by id, so an out-of-order response can only fill its own pill.
          if (!cancelled && client?.client_name) {
            setClientFilterLabels((prev) => ({ ...prev, [id]: client.client_name }));
          }
        } catch (error) {
          console.error('Error fetching client for filter pill:', error);
        }
      })();
    });
    return () => {
      cancelled = true;
    };
  }, [clientFilters, clientFilterLabels]);

  const printColumns = useMemo(() => (
    createPrintColumnsFromColumnDefinitions(Object.values(columnLibrary), {
      excludeColumnKeys: ['select', 'actions'],
      emptyValue: t('assetDashboardClient.print.emptyValue', { defaultValue: '-' }),
      renderers: {
        name: (asset) => asset.name,
        asset_tag: (asset) => asset.asset_tag || t('assetDashboardClient.print.emptyValue', { defaultValue: '-' }),
        asset_type: (asset) => getAssetTypeLabel(asset.asset_type),
        details: (asset) => renderAssetDetails(asset),
        status: (asset) => getAssetStatusLabel(asset.status),
        agent_status: (asset) => asset.rmm_provider && asset.rmm_device_id
          ? getAgentStatusLabel(asset.agent_status ?? 'unknown')
          : t('common.states.none', { defaultValue: 'None' }),
        client_name: (asset) => asset.client?.client_name
          || t('assetDashboardClient.details.unassigned', { defaultValue: 'Unassigned' }),
        contact_name: (asset) => asset.contact_name || t('assetDashboardClient.print.emptyValue', { defaultValue: '-' }),
        held_by: (asset) => asset.holder_name || t('assetDashboardClient.print.emptyValue', { defaultValue: '-' }),
        due: (asset) => formatExpectedCheckinDate(asset.open_checkout?.expected_checkin_at)
          || t('assetDashboardClient.print.emptyValue', { defaultValue: '-' }),
        group: (asset) => asset.group?.name || t('assetDashboardClient.print.emptyValue', { defaultValue: '-' }),
        import_source: (asset) =>
          formatAssetImportSourcesText(asset.import_sources) || t('assetDashboardClient.print.emptyValue', { defaultValue: '-' }),
        manufacturer: (asset) => asset.manufacturer || t('assetDashboardClient.print.emptyValue', { defaultValue: '-' }),
        model: (asset) => asset.model || t('assetDashboardClient.print.emptyValue', { defaultValue: '-' }),
        location: (asset) => asset.location || t('assetDashboardClient.print.emptyValue', { defaultValue: '-' }),
      },
    })
  ), [columnLibrary, getAgentStatusLabel, getAssetStatusLabel, getAssetTypeLabel, renderAssetDetails, t]);
  const {
    selectedColumnKeys: selectedAssetPrintColumnKeys,
    selectedColumns: selectedAssetPrintColumns,
    setSelectedColumnKeys: setSelectedAssetPrintColumnKeys,
    resetSelectedColumnKeys: resetSelectedAssetPrintColumnKeys,
  } = usePrintColumnSelection('print-columns:assets-list', printColumns);

  const [isPrintOptionsOpen, setIsPrintOptionsOpen] = useState(false);

  const { triggerPrint: triggerPrintAssets, isPreparing: isPreparingAssetPrint } = usePrintAction({
    onBeforePrint: preparePrintAssets,
    onAfterPrint: () => setPrintAssets([]),
  });

  return (
    <div className="relative p-6">
      <div className="space-y-6">
          <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
            <div>
              <h1 className="text-3xl font-bold text-gray-900">
                {t('assetDashboardClient.title', { defaultValue: 'Asset Workspace' })}
              </h1>
              <p className="text-sm text-gray-500">
                {t('assetDashboardClient.description', {
                  defaultValue: 'Operate at scale with filters, saved views, and bulk actions.'
                })}
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <ShareActionsMenu
                id="assets-share-actions"
                triggerSize="sm"
                tooltip={t('actions.print', { defaultValue: 'Print' })}
                actions={[
                  {
                    id: 'assets-share-print',
                    icon: Printer,
                    label: selectedAssetIds.length > 0
                      ? t('actions.printSelected', {
                          count: selectedAssetIds.length,
                          defaultValue: 'Print selected ({{count}})',
                        })
                      : t('actions.print', { defaultValue: 'Print' }),
                    onSelect: () => { void triggerPrintAssets(); },
                    disabled: isPreparingAssetPrint,
                  },
                  {
                    id: 'assets-share-print-options',
                    icon: Settings2,
                    label: t('actions.printOptions', { defaultValue: 'Print options' }),
                    onSelect: () => setIsPrintOptionsOpen(true),
                  },
                ] satisfies ShareAction[]}
              />
              <Button
                id="refresh-assets-button"
              variant="ghost"
              size="sm"
              className="gap-2"
              onClick={() => { void handleAssetAdded(); }}
            >
                <RefreshCw className="h-4 w-4" />
                {t('assetDashboardClient.actions.refreshData', { defaultValue: 'Refresh data' })}
              </Button>
              {canCreate && <QuickAddAsset onAssetAdded={() => { void handleAssetAdded(); }} />}
              {canCreate && (
                <Button asChild id="full-add-asset-button" variant="outline">
                  <Link href="/msp/assets/new">{t('assetDashboardClient.actions.fullAdd', { defaultValue: 'Full add' })}</Link>
                </Button>
              )}
              {canCreate && <LabelFirstAssetIntake />}
            </div>
          </div>

          <Card className="p-4 space-y-4" {...withDataAutomationId({ id: 'asset-toolbar-card' })}>
            <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
              <div className="flex flex-1 items-center gap-3">
                <div className="relative flex-1 max-w-md">
                  <SearchInput
                    id="asset-search-input"
                    placeholder={t('assetDashboardClient.filters.searchPlaceholder', {
                      defaultValue: 'Search by name, tag, serial number, or source ID'
                    })}
                    value={searchTerm}
                    onChange={(event) => setSearchTerm(event.target.value)}
                    onClear={() => setSearchTerm('')}
                    className="w-full h-9 text-sm"
                  />
                </div>
                  <Button
                    id="asset-filters-clear-button"
                    variant="ghost"
                    size="sm"
                    onClick={clearFilters}
                    disabled={!hasActiveFilters}
                  >
                  {t('assetDashboardClient.filters.reset', { defaultValue: 'Reset' })}
                  </Button>
                  <ListViewPicker id="assets-view-picker" controller={listViews} />
                </div>
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative w-44">
                  <SearchInput
                    id="asset-source-id-filter"
                    placeholder={t('assetDashboardClient.filters.sourceIdPlaceholder', {
                      defaultValue: 'Source ID'
                    })}
                    aria-label={t('assetDashboardClient.filters.sourceIdLabel', {
                      defaultValue: 'Filter by source ID'
                    })}
                    value={sourceIdFilter}
                    onChange={(event) => setSourceIdFilter(event.target.value)}
                    onClear={() => setSourceIdFilter('')}
                    className="w-full h-9 text-sm font-mono"
                  />
                </div>

                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button id="status-filter-button" variant="ghost" size="sm" className="gap-1">
                      <Filter className="h-4 w-4" />
                      {t('assetDashboardClient.filters.status', { defaultValue: 'Status' })}
                      <ChevronDown className="h-4 w-4" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" className="w-48">
                    {statusFilterOptions.map(({ value: status }: { value: string }) => (
                      <DropdownMenuItem key={status} id={`filter-status-${status}`} onSelect={(event) => event.preventDefault()}>
                        <Checkbox
                          id={`status-checkbox-${status}`}
                          checked={statusFilters.includes(status)}
                          onChange={() => toggleFilterValue(statusFilters, status, setStatusFilters)}
                          className="mr-2"
                        />
                        <span className="capitalize">{getAssetStatusLabel(status)}</span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>

                {/* F075: only offered once the list is narrowed to one client,
                    because a group belongs to a client. */}
                {clientGroups.length > 0 ? (
                  <CustomSelect
                    id="group-filter-select"
                    value={groupFilter}
                    onValueChange={setGroupFilter}
                    options={[
                      { value: '', label: t('assetDashboardClient.filters.allGroups', { defaultValue: 'All groups' }) },
                      ...clientGroups.map((group) => ({ value: group.group_id, label: group.name })),
                    ]}
                    className="min-w-[180px]"
                  />
                ) : null}

                <CustomSelect
                  id="ownership-filter-select"
                  value={ownershipFilter}
                  onValueChange={(value) => setOwnershipFilter(value as '' | 'client' | 'msp')}
                  options={[
                    { value: '', label: t('assetDashboardClient.filters.ownership.any', { defaultValue: 'Any ownership' }) },
                    { value: 'client', label: t('assetDashboardClient.filters.ownership.client', { defaultValue: 'Client-owned' }) },
                    { value: 'msp', label: t('assetDashboardClient.filters.ownership.msp', { defaultValue: 'MSP-owned' }) },
                  ]}
                  className="min-w-[160px]"
                />
                <CustomSelect
                  id="in-custody-filter-select"
                  value={inCustodyFilter}
                  onValueChange={(value) => setInCustodyFilter(value as '' | 'yes' | 'no')}
                  options={[
                    { value: '', label: t('assetDashboardClient.filters.custody.any', { defaultValue: 'Any custody' }) },
                    { value: 'yes', label: t('assetDashboardClient.filters.custody.inCustody', { defaultValue: 'In MSP custody' }) },
                    { value: 'no', label: t('assetDashboardClient.filters.custody.notInCustody', { defaultValue: 'Not in MSP custody' }) },
                  ]}
                  className="min-w-[160px]"
                />
                {checkoutEnabled ? (
                  <>
                    <CustomSelect
                      id="holder-kind-filter-select"
                      value={holderKindFilter}
                      onValueChange={(value) => setHolderKindFilter(value as '' | CheckoutHolderKind)}
                      options={[
                        { value: '', label: t('assetDashboardClient.filters.holderKind.any', { defaultValue: 'Any holder' }) },
                        ...DEFAULT_CHECKOUT_HOLDER_KINDS.map((kind) => ({ value: kind, label: holderKindLabel(t, kind) })),
                      ]}
                      className="min-w-[150px]"
                    />
                    <CustomSelect
                      id="overdue-filter-select"
                      value={overdueFilter}
                      onValueChange={(value) => setOverdueFilter(value as '' | 'overdue')}
                      options={[
                        { value: '', label: t('assetDashboardClient.filters.overdue.any', { defaultValue: 'Any due date' }) },
                        { value: 'overdue', label: t('assetDashboardClient.filters.overdue.overdue', { defaultValue: 'Overdue' }) },
                      ]}
                      className="min-w-[150px]"
                    />
                    <CustomSelect
                      id="acceptance-filter-select"
                      value={acceptanceFilter}
                      onValueChange={(value) => setAcceptanceFilter(value as '' | CheckoutAcceptanceState)}
                      options={[
                        { value: '', label: t('assetDashboardClient.filters.acceptance.any', { defaultValue: 'Any acceptance' }) },
                        ...(['pending', 'accepted', 'declined', 'not_required'] as const).map((state) => ({
                          value: state,
                          label: acceptanceStateLabel(t, state),
                        })),
                      ]}
                      className="min-w-[160px]"
                    />
                  </>
                ) : null}
                <CustomSelect
                  id="audit-filter-select"
                  value={auditFilter}
                  onValueChange={(value) => setAuditFilter(value as '' | 'present' | 'missing' | 'never' | 'stale90')}
                  options={[
                    { value: '', label: t('assetDashboardClient.filters.audit.any', { defaultValue: 'Any audit result' }) },
                    { value: 'present', label: t('assetDashboardClient.filters.audit.present', { defaultValue: 'Last audit: present' }) },
                    { value: 'missing', label: t('assetDashboardClient.filters.audit.missing', { defaultValue: 'Last audit: missing' }) },
                    { value: 'never', label: t('assetDashboardClient.filters.audit.never', { defaultValue: 'Never audited' }) },
                    { value: 'stale90', label: t('assetDashboardClient.filters.audit.stale', { defaultValue: 'Not audited in 90 days' }) },
                  ]}
                  className="min-w-[180px]"
                />

                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button id="type-filter-button" variant="ghost" size="sm" className="gap-1">
                      <Filter className="h-4 w-4" />
                      {t('assetDashboardClient.filters.type', { defaultValue: 'Type' })}
                      <ChevronDown className="h-4 w-4" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" className="w-52">
                    {typeFilterOptions.map((type) => (
                      <DropdownMenuItem key={type} id={`filter-type-${type}`} onSelect={(event) => event.preventDefault()}>
                        <Checkbox
                          id={`type-checkbox-${type}`}
                          checked={typeFilters.includes(type)}
                          onChange={() => toggleFilterValue(typeFilters, type, setTypeFilters)}
                          className="mr-2"
                        />
                        <span className="capitalize">{getAssetTypeLabel(type)}</span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>

                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button id="agent-status-filter-button" variant="ghost" size="sm" className="gap-1">
                      <Monitor className="h-4 w-4" />
                      {t('assetDashboardClient.filters.agent', { defaultValue: 'Agent' })}
                      <ChevronDown className="h-4 w-4" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" className="w-48">
                    {agentStatusOptions.map(({ value }) => (
                      <DropdownMenuItem key={value} id={`filter-agent-${value}`} onSelect={(event) => event.preventDefault()}>
                        <Checkbox
                          id={`agent-checkbox-${value}`}
                          checked={agentStatusFilters.includes(value)}
                          onChange={() => toggleFilterValue(agentStatusFilters, value, setAgentStatusFilters)}
                          className="mr-2"
                        />
                        <span>{getAgentStatusLabel(value)}</span>
                      </DropdownMenuItem>
                    ))}
                    <DropdownMenuSeparator />
                    {rmmManagedOptions.map(({ value, label }) => (
                      <DropdownMenuItem key={value} id={`filter-rmm-${value}`} onSelect={(event) => event.preventDefault()}>
                        <Checkbox
                          id={`rmm-checkbox-${value}`}
                          checked={rmmManagedFilter.includes(value)}
                          onChange={() => toggleFilterValue(rmmManagedFilter, value, setRmmManagedFilter)}
                          className="mr-2"
                        />
                        <span>{label}</span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>

                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button id="column-chooser-button" variant="ghost" size="sm" className="gap-1">
                      {t('assetDashboardClient.filters.columns', { defaultValue: 'Columns' })}
                      <ChevronDown className="h-4 w-4" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-56">
                    {(Object.keys(columnLibrary) as ColumnKey[]).map((key) => (
                      <DropdownMenuItem key={key} id={`column-toggle-${key}`} onSelect={(event) => event.preventDefault()}>
                        <Checkbox
                          id={`column-checkbox-${key}`}
                          checked={visibleColumnIds.includes(key)}
                          onChange={() => toggleColumn(key)}
                          className="mr-2"
                        />
                        <span className="capitalize">
                          {t(`assetDashboardClient.columns.${key}`, {
                            defaultValue: key.replace('_', ' ')
                          })}
                        </span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>

                <div className="flex items-center gap-1 border-l border-gray-200 pl-2 ml-1">
                  <ClientPicker
                    id="asset-client-filter"
                    selectedClientId={clientFilters[0] ?? null}
                    onSelect={(clientId) => setClientFilters(clientId ? [clientId] : [])}
                    filterState={clientFilterState}
                    onFilterStateChange={setClientFilterState}
                    clientTypeFilter={clientTypeFilter}
                    onClientTypeFilterChange={setClientTypeFilter}
                    placeholder={t('assetDashboardClient.filters.client.placeholder', { defaultValue: 'Client' })}
                    fitContent
                    triggerVariant="ghost"
                    triggerSize="sm"
                    className="min-w-[200px]"
                    triggerButtonClassName="gap-1"
                  />
                  {clientFilters.length > 0 && (
                    <Button
                      id="asset-client-filter-clear"
                      variant="ghost"
                      size="sm"
                      className="px-0 w-9"
                      aria-label={t('assetDashboardClient.filters.client.clear', {
                        defaultValue: 'Clear client filter'
                      })}
                      onClick={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        setClientFilters([]);
                      }}
                    >
                      <X className="h-4 w-4" />
                    </Button>
                  )}
                </div>
              </div>
            </div>

            {(sourceIdFilter.trim().length > 0 || statusFilters.length > 0 || typeFilters.length > 0 || clientFilters.length > 0 || agentStatusFilters.length > 0 || rmmManagedFilter.length > 0) && (
              <div className="flex flex-wrap gap-2" {...withDataAutomationId({ id: 'active-filters-bar' })}>
                {sourceIdFilter.trim() && (
                  <Badge key="source-id-pill" variant="outline" className="flex items-center gap-2">
                    {t('assetDashboardClient.activeFilters.sourceId', {
                      defaultValue: 'Source ID: {{value}}',
                      value: sourceIdFilter.trim()
                    })}
                    <Button
                      id="remove-source-id-filter"
                      variant="ghost"
                      size="icon"
                      className="h-6 w-6"
                      onClick={() => setSourceIdFilter('')}
                    >
                      ×
                    </Button>
                  </Badge>
                )}
                {statusFilters.map((status) => (
                  <Badge key={`status-pill-${status}`} variant="outline" className="flex items-center gap-2">
                    {t('assetDashboardClient.activeFilters.status', {
                      defaultValue: 'Status: {{value}}',
                      value: getAssetStatusLabel(status)
                    })}
                    <Button
                      id={`remove-status-${status}`}
                      variant="ghost"
                      size="icon"
                      className="h-6 w-6"
                      onClick={() => toggleFilterValue(statusFilters, status, setStatusFilters)}
                    >
                      ×
                    </Button>
                  </Badge>
                ))}
                {typeFilters.map((type) => (
                  <Badge key={`type-pill-${type}`} variant="outline" className="flex items-center gap-2">
                    {t('assetDashboardClient.activeFilters.type', {
                      defaultValue: 'Type: {{value}}',
                      value: getAssetTypeLabel(type)
                    })}
                    <Button
                      id={`remove-type-${type}`}
                      variant="ghost"
                      size="icon"
                      className="h-6 w-6"
                      onClick={() => toggleFilterValue(typeFilters, type, setTypeFilters)}
                    >
                      ×
                    </Button>
                  </Badge>
                ))}
                {clientFilters.map((clientId) => {
                  const label = clientFilterLabels[clientId] ?? t('assetDashboardClient.filters.client.placeholder', { defaultValue: 'Client' });
                  return (
                    <Badge key={`client-pill-${clientId}`} variant="outline" className="flex items-center gap-2">
                      {t('assetDashboardClient.activeFilters.client', {
                        defaultValue: 'Client: {{value}}',
                        value: label
                      })}
                      <Button
                        id={`remove-client-${clientId}`}
                        variant="ghost"
                        size="icon"
                        className="h-6 w-6"
                        onClick={() => toggleFilterValue(clientFilters, clientId, setClientFilters)}
                      >
                        ×
                      </Button>
                    </Badge>
                  );
                })}
                {agentStatusFilters.map((status) => {
                  const label = getAgentStatusLabel(status);
                  return (
                    <Badge key={`agent-pill-${status}`} variant="outline" className="flex items-center gap-2">
                      {t('assetDashboardClient.activeFilters.agent', {
                        defaultValue: 'Agent: {{value}}',
                        value: label
                      })}
                      <Button
                        id={`remove-agent-${status}`}
                        variant="ghost"
                        size="icon"
                        className="h-6 w-6"
                        onClick={() => toggleFilterValue(agentStatusFilters, status, setAgentStatusFilters)}
                      >
                        ×
                      </Button>
                    </Badge>
                  );
                })}
                {rmmManagedFilter.map((filter) => {
                  const label = rmmManagedOptions.find(opt => opt.value === filter)?.label || filter;
                  return (
                    <Badge key={`rmm-pill-${filter}`} variant="outline" className="flex items-center gap-2">
                      {label}
                      <Button
                        id={`remove-rmm-${filter}`}
                        variant="ghost"
                        size="icon"
                        className="h-6 w-6"
                        onClick={() => toggleFilterValue(rmmManagedFilter, filter, setRmmManagedFilter)}
                      >
                        ×
                      </Button>
                    </Badge>
                  );
                })}
              </div>
            )}
          </Card>

          <Card className="p-6 space-y-6">
            <div className="grid grid-cols-1 lg:grid-cols-4 gap-4" {...withDataAutomationId({ id: 'asset-metrics-strip' })}>
              <SummaryTile
                id="metric-total-assets"
                title={t('assetDashboardClient.metrics.totalAssets.title', { defaultValue: 'Total Assets' })}
                helper={t('assetDashboardClient.metrics.totalAssets.helper', { defaultValue: 'Across all clients' })}
                icon={<Boxes className="h-4 w-4 text-blue-500" />}
                value={totalAssets}
                isLoading={loading}
              />
              <SummaryTile
                id="metric-active-schedules"
                title={t('assetDashboardClient.metrics.activeSchedules.title', { defaultValue: 'Active Schedules' })}
                helper={t('assetDashboardClient.metrics.activeSchedules.helper', { defaultValue: 'Lifecycle automation' })}
                icon={<TrendingUp className="h-4 w-4 text-emerald-500" />}
                value={maintenanceStats.totalSchedules}
                isLoading={loading}
              />
              <SummaryTile
                id="metric-overdue-maintenance"
                title={t('assetDashboardClient.metrics.overdueMaintenance.title', { defaultValue: 'Maintenance Overdue' })}
                helper={t('assetDashboardClient.metrics.overdueMaintenance.helper', { defaultValue: 'Needs attention' })}
                icon={<AlertTriangle className="h-4 w-4 text-amber-500" />}
                value={maintenanceStats.overdueMaintenances}
                isLoading={loading}
              />
              <SummaryTile
                id="metric-upcoming-maintenance"
                title={t('assetDashboardClient.metrics.upcomingMaintenance.title', { defaultValue: 'Upcoming Maintenance' })}
                helper={t('assetDashboardClient.metrics.upcomingMaintenance.helper', { defaultValue: 'Next 30 days' })}
                icon={<Clock className="h-4 w-4 text-violet-500" />}
                value={maintenanceStats.upcomingMaintenances}
                isLoading={loading}
              />
            </div>

            <AssetTypeBreakdownCard
              getTypeLabel={getAssetTypeLabel}
              counts={assetTypeCounts}
              activeTypes={typeFilters}
              onSelectType={(slug) => toggleFilterValue(typeFilters, slug, setTypeFilters)}
            />

            <ShortcutActiveRegion id="assets-shortcut-region" className="outline-none">
              <DataTable
                id="asset-table"
                data={assets}
                columns={columns}
                pagination
                pageSize={pageSize}
                currentPage={currentPage}
                totalItems={totalAssets}
                onPageChange={setCurrentPage}
                onItemsPerPageChange={setPageSize}
                onRowClick={(asset) => openAssetRecordPage(asset.asset_id)}
                manualSorting={true}
                sortBy={sortBy}
                sortDirection={sortDirection}
                onSortChange={handleTableSortChange}
                columnSizing={columnSizing}
                onColumnSizingChange={setColumnSizing}
              />
            </ShortcutActiveRegion>
            <div className="app-print-root app-print-only">
              <PrintableTable
                title={selectedAssetIds.length > 0
                  ? t('assetDashboardClient.print.selectedTitle', {
                      count: selectedAssetIds.length,
                      defaultValue: 'Selected Assets',
                    })
                  : t('assetDashboardClient.print.title', { defaultValue: 'Assets' })}
                subtitle={t('assetDashboardClient.print.subtitle', {
                  count: printAssets.length,
                  defaultValue: '{{count}} assets',
                })}
                rows={printAssets}
                columns={selectedAssetPrintColumns}
                getRowKey={(asset) => asset.asset_id}
                emptyMessage={t('assetDashboardClient.print.noAssets', { defaultValue: 'No assets to print' })}
              />
            </div>
          </Card>
      </div>
      <PrintOptionsDialog
        id="assets-print-options-dialog"
        open={isPrintOptionsOpen}
        onOpenChange={setIsPrintOptionsOpen}
        title={t('assetDashboardClient.print.optionsDialog.title', { defaultValue: 'Print options' })}
        description={t('assetDashboardClient.print.optionsDialog.description', {
          defaultValue: 'Choose which columns to include when printing assets.',
        })}
        columns={printColumns}
        selectedColumnKeys={selectedAssetPrintColumnKeys}
        onSelectedColumnKeysChange={setSelectedAssetPrintColumnKeys}
        onReset={resetSelectedAssetPrintColumnKeys}
        onPrint={() => triggerPrintAssets()}
        isPrinting={isPreparingAssetPrint}
        printLabel={selectedAssetIds.length > 0
          ? t('actions.printSelected', {
              count: selectedAssetIds.length,
              defaultValue: 'Print selected ({{count}})',
            })
          : t('actions.print', { defaultValue: 'Print' })
        }
      />
      <Dialog
        id="bulk-status-assets"
        isOpen={isBulkStatusOpen}
        onClose={() => setIsBulkStatusOpen(false)}
        title={t('assetDashboardClient.bulk.statusDialog.title', { defaultValue: 'Set asset status' })}
        className="max-w-md"
        disableFocusTrap
        footer={(
          <div className="flex justify-end gap-2">
            <Button id="bulk-status-cancel" variant="outline" onClick={() => setIsBulkStatusOpen(false)}>
              {t('common.actions.cancel', { defaultValue: 'Cancel' })}
            </Button>
            <Button id="bulk-status-apply" onClick={() => { void handleBulkStatusUpdate(); }} disabled={bulkActionLoading}>
              {bulkActionLoading
                ? t('assetDashboardClient.bulk.actions.applying', { defaultValue: 'Applying...' })
                : t('assetDashboardClient.bulk.actions.apply', { defaultValue: 'Apply' })}
            </Button>
          </div>
        )}
      >
        <DialogContent>
          <div className="space-y-4">
            <p className="text-sm text-gray-600">
              {t('assetDashboardClient.bulk.statusDialog.description', {
                defaultValue: 'Update {{count}} selected asset(s).',
                count: selectedAssetIds.length,
              })}
            </p>
            <CustomSelect
              id="bulk-status-select"
              value={bulkStatusValue}
              onValueChange={setBulkStatusValue}
              options={statusFilterOptions}
            />
          </div>
        </DialogContent>
      </Dialog>

      <Dialog
        id="bulk-location-assets"
        isOpen={isBulkLocationOpen}
        onClose={() => setIsBulkLocationOpen(false)}
        title={t('assetDashboardClient.bulk.locationDialog.title', { defaultValue: 'Set asset location' })}
        className="max-w-lg"
        disableFocusTrap
        footer={(
          <div className="flex justify-end gap-2">
            <Button id="bulk-location-cancel" variant="outline" onClick={() => setIsBulkLocationOpen(false)}>
              {t('common.actions.cancel', { defaultValue: 'Cancel' })}
            </Button>
            <Button
              id="bulk-location-apply"
              onClick={() => { void handleBulkLocationUpdate(); }}
              disabled={
                bulkActionLoading ||
                (bulkLocationMode === 'saved' && !bulkLocationId) ||
                (bulkLocationMode === 'custom' && bulkCustomLocation.trim().length === 0)
              }
            >
              {bulkActionLoading
                ? t('assetDashboardClient.bulk.actions.applying', { defaultValue: 'Applying...' })
                : t('assetDashboardClient.bulk.actions.apply', { defaultValue: 'Apply' })}
            </Button>
          </div>
        )}
      >
        <DialogContent>
          <div className="space-y-4">
            <p className="text-sm text-gray-600">
              {t('assetDashboardClient.bulk.locationDialog.description', {
                defaultValue: 'Update {{count}} selected asset(s).',
                count: selectedAssetIds.length,
              })}
            </p>
            <CustomSelect
              id="bulk-location-mode"
              value={bulkLocationMode}
              onValueChange={(value) => setBulkLocationMode(value as 'saved' | 'custom' | 'clear')}
              options={[
                {
                  value: 'saved',
                  label: t('assetDashboardClient.bulk.locationDialog.savedLocation', {
                    defaultValue: 'Saved client location'
                  }),
                  disabled: !canBulkAssignSavedLocation,
                } as SelectOption,
                {
                  value: 'custom',
                  label: t('assetDashboardClient.bulk.locationDialog.customLocation', {
                    defaultValue: 'Custom location'
                  }),
                },
                {
                  value: 'clear',
                  label: t('assetDashboardClient.bulk.locationDialog.clearLocation', {
                    defaultValue: 'Clear location'
                  }),
                },
              ]}
            />
            {!canBulkAssignSavedLocation && (
              <p className="text-xs text-gray-500">
                {t('assetDashboardClient.bulk.locationDialog.savedDisabled', {
                  defaultValue: 'Saved client locations are available only when all selected assets are visible and belong to one client.'
                })}
              </p>
            )}
            {bulkLocationMode === 'saved' && (
              <CustomSelect
                id="bulk-location-select"
                value={bulkLocationId}
                onValueChange={setBulkLocationId}
                options={bulkLocationOptions}
                placeholder={bulkLocationsLoading
                  ? t('assetDashboardClient.bulk.locationDialog.loadingLocations', { defaultValue: 'Loading locations...' })
                  : t('assetDashboardClient.bulk.locationDialog.selectLocation', { defaultValue: 'Select location' })}
                disabled={!canBulkAssignSavedLocation || bulkLocationsLoading}
              />
            )}
            {bulkLocationMode === 'custom' && (
              <Input
                id="bulk-custom-location"
                value={bulkCustomLocation}
                onChange={(event) => setBulkCustomLocation(event.target.value)}
                placeholder={t('assetDashboardClient.bulk.locationDialog.customPlaceholder', {
                  defaultValue: 'Enter a custom location or area'
                })}
              />
            )}
          </div>
        </DialogContent>
      </Dialog>

      <Dialog
        id="bulk-delete-assets"
        isOpen={isBulkDeleteOpen}
        onClose={() => setIsBulkDeleteOpen(false)}
        title={t('assetDashboardClient.bulk.deleteDialog.title', { defaultValue: 'Delete selected assets' })}
        className="max-w-md"
        footer={(
          <div className="flex justify-end gap-2">
            <Button id="bulk-delete-cancel" variant="outline" onClick={() => setIsBulkDeleteOpen(false)}>
              {t('common.actions.cancel', { defaultValue: 'Cancel' })}
            </Button>
            <Button id="bulk-delete-confirm" variant="destructive" onClick={() => { void handleBulkDelete(); }} disabled={bulkActionLoading}>
              {bulkActionLoading
                ? t('assetDashboardClient.bulk.actions.deleting', { defaultValue: 'Deleting...' })
                : t('common.actions.delete', { defaultValue: 'Delete' })}
            </Button>
          </div>
        )}
      >
        <DialogContent>
          <p className="text-sm text-gray-600">
            {t('assetDashboardClient.bulk.deleteDialog.description', {
              defaultValue: 'Delete {{count}} selected asset(s). Assets with dependencies may be skipped.',
              count: selectedAssetIds.length,
            })}
          </p>
        </DialogContent>
      </Dialog>
      <Dialog
        id="bulk-assign-assets"
        isOpen={isBulkAssignOpen}
        onClose={() => setIsBulkAssignOpen(false)}
        title={t('assetDashboardClient.bulk.assignDialog.title', { defaultValue: 'Assign to contact' })}
        className="max-w-lg"
        footer={(
          <div className="flex justify-between gap-2">
            <Button
              id="bulk-assign-unassign"
              variant="outline"
              disabled={bulkActionLoading}
              onClick={() => { void handleBulkAssignContact(null); }}
            >
              {t('assetBento.unassign', { defaultValue: 'Unassign' })}
            </Button>
            <Button id="bulk-assign-cancel" variant="secondary" onClick={() => setIsBulkAssignOpen(false)}>
              {t('common.actions.cancel', { defaultValue: 'Cancel' })}
            </Button>
          </div>
        )}
      >
        <DialogContent>
          <div className="space-y-4">
            <p className="text-sm text-gray-600">
              {t('assetDashboardClient.bulk.assignDialog.description', {
                defaultValue: 'Assign {{count}} selected asset(s) to one of this client\u2019s contacts.',
                count: selectedAssetIds.length,
              })}
            </p>
            <ContactPicker
              id="bulk-assign-contact-picker"
              label={t('assetDashboardClient.table.assignedTo', { defaultValue: 'Assigned to' })}
              contacts={bulkContacts}
              value={''}
              onValueChange={(value) => { if (value) void handleBulkAssignContact(value); }}
              clientId={singleClientSelectionId ?? undefined}
              placeholder={t('assetForm.placeholders.selectContact', { defaultValue: 'Select a contact' })}
              disabled={bulkActionLoading}
              buttonWidth="full"
            />
          </div>
        </DialogContent>
      </Dialog>
      {checkoutEnabled ? (
        <>
          <CheckOutDialog
            id="bulk-check-out-assets"
            isOpen={isBulkCheckOutOpen}
            onClose={() => setIsBulkCheckOutOpen(false)}
            clientId={singleClientSelectionId ?? ''}
            ownership={bulkSelectionIsMspOwned ? 'msp' : 'client'}
            itemSummary={t('assetDashboardClient.bulk.checkOutDialog.summary', {
              defaultValue: 'Check out {{count}} selected asset(s) to one holder.',
              count: selectedAssetIds.length,
            })}
            title={t('assetDashboardClient.bulk.checkOutDialog.title', { defaultValue: 'Check out selected assets' })}
            onConfirm={handleBulkCheckOut}
          />
          <ConfirmationDialog
            id="bulk-check-in-confirm-dialog"
            isOpen={isBulkCheckInOpen}
            onClose={() => setIsBulkCheckInOpen(false)}
            onConfirm={() => { void handleBulkCheckIn(); }}
            title={t('assetDashboardClient.bulk.checkInDialog.title', { defaultValue: 'Check in selected assets' })}
            message={t('assetDashboardClient.bulk.checkInDialog.message', {
              defaultValue: 'Check in every selected asset that has an open checkout ({{count}} selected). Assets that are not checked out are skipped.',
              count: selectedAssetIds.length,
            })}
            confirmLabel={t('assetDashboardClient.bulk.actionBar.checkIn', { defaultValue: 'Check in' })}
            cancelLabel={t('common.actions.cancel', { defaultValue: 'Cancel' })}
            isConfirming={bulkActionLoading}
          />
        </>
      ) : null}
      <Dialog
        id="bulk-add-to-group"
        isOpen={isBulkGroupOpen}
        onClose={() => setIsBulkGroupOpen(false)}
        title={t('assetDashboardClient.bulk.groupDialog.title', { defaultValue: 'Add to group' })}
        className="max-w-lg"
        footer={(
          <div className="flex justify-end gap-2">
            <Button id="bulk-group-cancel" variant="secondary" onClick={() => setIsBulkGroupOpen(false)}>
              {t('common.actions.cancel', { defaultValue: 'Cancel' })}
            </Button>
            <Button
              id="bulk-group-apply"
              disabled={bulkActionLoading || (!bulkGroupId && !newGroupName.trim())}
              onClick={() => { void handleBulkAddToGroup(); }}
            >
              {t('common.actions.save', { defaultValue: 'Save' })}
            </Button>
          </div>
        )}
      >
        <DialogContent>
          <div className="space-y-4">
            <p className="text-sm text-gray-600">
              {t('assetDashboardClient.bulk.groupDialog.description', {
                defaultValue: 'Add {{count}} selected asset(s) to one of this client\u2019s groups, or create a new one.',
                count: selectedAssetIds.length,
              })}
            </p>
            <CustomSelect
              id="bulk-group-select"
              value={bulkGroupId}
              onValueChange={setBulkGroupId}
              options={[
                { value: '', label: t('assetDashboardClient.bulk.groupDialog.newGroup', { defaultValue: 'Create a new group' }) },
                ...clientGroups.map((group) => ({ value: group.group_id, label: group.name })),
              ]}
            />
            {!bulkGroupId ? (
              <div className="space-y-2">
                <label className="block text-sm font-medium" htmlFor="bulk-group-name">
                  {t('assetGroups.fields.name', { defaultValue: 'Name' })}
                  <Input id="bulk-group-name" value={newGroupName} onChange={(event) => setNewGroupName(event.target.value)} />
                </label>
                <div>
                  <label className="block text-sm font-medium" htmlFor="bulk-group-kind">
                    {t('assetGroups.fields.kind', { defaultValue: 'Kind' })}
                  </label>
                  <CustomSelect
                    id="bulk-group-kind"
                    value={newGroupKind}
                    onValueChange={(value) => setNewGroupKind(value as AssetGroupKind)}
                    options={[
                      { value: 'bundle', label: t('assetGroups.kinds.bundle', { defaultValue: 'Bundle' }) },
                      { value: 'shared_workspace', label: t('assetGroups.kinds.shared_workspace', { defaultValue: 'Shared workspace' }) },
                    ]}
                    className="mt-1"
                  />
                </div>
              </div>
            ) : null}
          </div>
        </DialogContent>
      </Dialog>
      <ConfirmationDialog
        id="bulk-group-confirm-workspace-dialog"
        isOpen={confirmBulkWorkspace}
        onClose={() => setConfirmBulkWorkspace(false)}
        onConfirm={() => { void applyBulkAddToGroup(); }}
        title={t('assetGroups.confirmUnassignTitle', { defaultValue: 'Unassign these assets?' })}
        message={t('assetGroups.confirmUnassignMessage', {
          defaultValue: 'A shared workspace has users rather than one assignee, so {{count}} asset(s) will be unassigned.',
          count: assets.filter((asset) => selectedAssetIds.includes(asset.asset_id) && asset.contact_name_id).length,
        })}
        confirmLabel={t('assetGroups.addAssets', { defaultValue: 'Add assets' })}
        cancelLabel={t('common.actions.cancel', { defaultValue: 'Cancel' })}
        isConfirming={bulkActionLoading}
      />
      <BulkActionBar
        idPrefix="asset-bulk-action-bar"
        count={selectedAssetIds.length}
        selectedLabel={t('assetDashboardClient.bulk.actionBar.selectedCount', {
          defaultValue: '{{count}} selected',
          count: selectedAssetIds.length,
        })}
        actions={[
          ...(canUpdate ? [{
            id: 'status',
            label: t('assetDashboardClient.bulk.actionBar.setStatus', { defaultValue: 'Set status' }),
            icon: <CircleDot className="h-4 w-4" />,
            onClick: () => setIsBulkStatusOpen(true),
          }] : []),
          ...(canUpdate ? [{
            id: 'location',
            label: t('assetDashboardClient.bulk.actionBar.setLocation', { defaultValue: 'Set location' }),
            icon: <MapPin className="h-4 w-4" />,
            onClick: () => {
              setBulkLocationMode(canBulkAssignSavedLocation ? 'saved' : 'custom');
              setIsBulkLocationOpen(true);
            },
          }] : []),
          ...(canUpdate && checkoutEnabled ? [{
            id: 'check-out',
            label: t('assetDashboardClient.bulk.actionBar.checkOut', { defaultValue: 'Check out' }),
            icon: <LogOut className="h-4 w-4" />,
            // Holder pickers (contact, location, asset, client) are scoped to one client, like Assign was.
            disabled: !singleClientSelectionId,
            onClick: () => setIsBulkCheckOutOpen(true),
          }, {
            id: 'check-in',
            label: t('assetDashboardClient.bulk.actionBar.checkIn', { defaultValue: 'Check in' }),
            icon: <LogIn className="h-4 w-4" />,
            onClick: () => setIsBulkCheckInOpen(true),
          }] : []),
          ...(canUpdate && !checkoutEnabled ? [{
            id: 'assign',
            label: t('assetDashboardClient.bulk.actionBar.assignContact', { defaultValue: 'Assign to contact' }),
            icon: <UserPlus className="h-4 w-4" />,
            disabled: !singleClientSelectionId,
            onClick: () => setIsBulkAssignOpen(true),
          }] : []),
          ...(canUpdate ? [{
            id: 'group',
            label: t('assetDashboardClient.bulk.actionBar.addToGroup', { defaultValue: 'Add to group' }),
            icon: <Boxes className="h-4 w-4" />,
            disabled: !singleClientSelectionId,
            onClick: () => setIsBulkGroupOpen(true),
          }] : []),
          {
            id: 'print-labels',
            label: t('assetDashboardClient.bulk.actionBar.printLabels', { defaultValue: 'Print labels' }),
            icon: <Printer className="h-4 w-4" />,
            disabled: selectedAssetIds.length > MAX_LABELS_PER_REQUEST,
            title: selectedAssetIds.length > MAX_LABELS_PER_REQUEST
              ? t('assetDashboardClient.bulk.actionBar.printLabelsLimit', {
                  defaultValue: 'You can print at most {{max}} labels at a time',
                  max: MAX_LABELS_PER_REQUEST,
                })
              : undefined,
            onClick: () => setIsPrintLabelsOpen(true),
          },
          ...(canDelete ? [{
            id: 'delete',
            label: t('assetDashboardClient.bulk.actionBar.delete', { defaultValue: 'Delete' }),
            icon: <Trash2 className="h-4 w-4" />,
            onClick: () => setIsBulkDeleteOpen(true),
            destructive: true,
          }] : []),
        ]}
        onClear={() => setSelectedAssetIds([])}
        clearLabel={t('assetDashboardClient.bulk.actionBar.clear', { defaultValue: 'Clear' })}
      />
      {isPrintLabelsOpen && (
        <LabelPrintDialog
          isOpen={isPrintLabelsOpen}
          onClose={() => setIsPrintLabelsOpen(false)}
          labelClass="asset-identity"
          ids={selectedAssetIds}
          idPrefix="asset-print-labels"
        />
      )}
      <AssetCommandPalette
        isOpen={isCommandPaletteOpen}
        assets={assets}
        filteredAssets={assets}
        hasActiveFilters={hasActiveFilters}
        onClose={() => setIsCommandPaletteOpen(false)}
        onSelectAsset={handleCommandSelectAsset}
        onCreateAsset={triggerQuickAdd}
        onRefreshData={() => { void handleAssetAdded(); }}
        onClearFilters={clearFilters}
      />

      <AssetDetailDrawerClient
        isOpen={isDrawerOpen}
        selectedAssetId={drawerAssetId}
        activeTab={activeDrawerTab}
        asset={drawerData.asset}
        maintenanceReport={drawerData.maintenanceReport}
        maintenanceHistory={drawerData.maintenanceHistory}
        history={drawerData.history}
        tickets={drawerData.tickets}
        documents={drawerData.documents}
        error={drawerError}
        isLoading={drawerLoading}
        onClose={handleDrawerClose}
        onTabChange={handleDrawerTabChange}
      />

      {renderQuickAddTicket({
        open: Boolean(ticketDialogAsset),
        onOpenChange: (open) => {
          if (!open) setTicketDialogAsset(null);
        },
        onTicketAdded: () => setTicketDialogAsset(null),
        prefilledClient: ticketDialogAsset?.client_id
          ? {
              id: ticketDialogAsset.client_id,
              name:
                ticketDialogAsset.client?.client_name ||
                t('assetDetailHeader.values.unknownClient', { defaultValue: 'Unknown Client' }),
            }
          : undefined,
        assetId: ticketDialogAsset?.asset_id,
        assetName: ticketDialogAsset?.name,
      })}
    </div>
  );
}

type SummaryTileProps = {
  id: string;
  title: string;
  helper: string;
  value: number;
  icon: ReactNode;
  isLoading?: boolean;
};

function SummaryTile({ id, title, helper, value, icon, isLoading }: SummaryTileProps) {
  return (
    <Card className="p-4" {...withDataAutomationId({ id })}>
      <div className="flex items-center gap-3">
        <div className="rounded-lg bg-gray-100 p-2 text-gray-700">
          {icon}
        </div>
        <div>
          <p className="text-sm font-medium text-gray-600">{title}</p>
          {isLoading ? (
            <div className="mt-1 h-6 w-20 animate-pulse rounded skeleton-fill" />
          ) : (
            <p className="text-2xl font-semibold text-gray-900">{value}</p>
          )}
          <p className="text-xs text-gray-500">{helper}</p>
        </div>
      </div>
    </Card>
  );
}
