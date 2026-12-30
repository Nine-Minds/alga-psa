'use client';

import { useAssetSurfaceControls } from '../context/AssetSurfaceAccessContext';
import { useState, useEffect, useMemo, useCallback, useRef, type ReactNode } from 'react';
import { useAssetCrossFeature } from '../context/AssetCrossFeatureContext';
import { useRegisterUIComponent } from '@alga-psa/ui/ui-reflection/useRegisterUIComponent';
import { withDataAutomationId } from '@alga-psa/ui/ui-reflection/withDataAutomationId';
import { useClientDrawer } from '@alga-psa/ui';
import { useFeatureFlag } from '@alga-psa/ui/hooks/useFeatureFlag';
import { Card } from '@alga-psa/ui/components/Card';
import { TableColumnChooser, TableColumnFilter } from '@alga-psa/ui/components/TableColumnControls';
import { osLabel } from '../lib/assetSignals';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { CustodyBadge, useCustodyBadges } from './custody/CustodyBadge';
import { RmaBadge, useRmaBadges } from './warranty/RmaBadge';
import { AssetAgentCell, AssetCoverageCell, AssetPatchingCell } from './assetListCells';
import ClientNameCell from '@alga-psa/ui/components/ClientNameCell';
import { Button } from '@alga-psa/ui/components/Button';
import { FormActions } from '@alga-psa/ui/components/FormActions';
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
import { Badge } from '@alga-psa/ui/components/Badge';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { ContactPicker } from '@alga-psa/ui/components/ContactPicker';
import CustomSelect, { type SelectOption } from '@alga-psa/ui/components/CustomSelect';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator
} from '@alga-psa/ui/components/DropdownMenu';
import type { Asset, AssetGroup, AssetGroupKind, AssetListResponse, AssetStatus, ClientMaintenanceSummary, ColumnDefinition, IClientLocation, IContact } from '@alga-psa/types';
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
import { getClientContactsForAssets, getClientLocationsForAssets } from '../actions/clientLookupActions';
import { addAssetsToGroup, createAssetGroup, listAssetGroups } from '../actions/assetGroupActions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useClientPickerSearch } from '@alga-psa/ui/context';
import { useRangeSelection } from '@alga-psa/ui/hooks';
import { toast } from 'react-hot-toast';
import { formatClientLocation } from '../lib/formatClientLocation';
import { QuickAddAsset } from './QuickAddAsset';
import LabelFirstAssetIntake from './LabelFirstAssetIntake';
import { AssetCommandPalette } from './AssetCommandPalette';
import { AssetTypeBreakdownCard } from './AssetTypeBreakdownCard';
import { assetTypeLabel, useAssetTypeRegistry } from './shared/useAssetTypeOptions';
import { buildAssetStatusOptions, useAssetStatusRegistry } from './shared/useAssetStatusOptions';
import { assetStatusLabel } from '../lib/assetStatus';
import { formatAssetImportSourcesText, formatImportSourceSystem } from '../lib/assetImportSourceDisplay';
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
import { Monitor, Server, Smartphone, Printer, Network, Boxes, Clock, AlertTriangle, TrendingUp, MoreVertical, ChevronDown, RefreshCw, X, Settings2, Trash2, MapPin, CircleDot, UserPlus, LogIn, LogOut, Plus } from 'lucide-react';
import { MAX_LABELS_PER_REQUEST } from '@alga-psa/types';
import { LabelPrintDialog } from '@alga-psa/ui/components/labels/LabelPrintDialog';
import {
  ListCard,
  ListCardBody,
  ListPage,
  ListPageActions,
  ListPageHeading,
  ListToolbarSurface,
} from '@alga-psa/ui/components/ListToolbar';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import {
  clientFilter,
  multiSelectFilter,
  selectFilter,
  textFilter,
  toggleFilter,
} from '@alga-psa/ui/components/ListFilters';
import { useListController } from '@alga-psa/ui/hooks/useListController';
import type { ListState } from '@alga-psa/ui/lib/listAddress';
import {
  keepSavedViewsInAddress,
  LIST_VIEW_URL_PARAM,
  listViewParam,
  type AssetListViewFilters,
  type LoadedListViews,
} from '@alga-psa/list-views';
import { useListViews, useOpenedListViews } from '@alga-psa/list-views/hooks';
import { ListViewPicker } from '@alga-psa/list-views/components';
import {
  assetColumnsFromView,
  assetColumnsToView,
  createAssetListViewAdapter,
  DEFAULT_ASSET_LIST_SORT,
  type AssetListLiveState,
} from '../lib/assetListViewAdapter';
import {
  ASSET_LIST_PARAMS,
  ASSET_TEXT_FILTERS,
  assetListQuery,
  assetListValues,
  DEFAULT_ASSET_PAGE_SIZE,
  openAssetList,
  toAssetViewFilters,
  type AssetListValues,
} from '../lib/assetListAddress';

interface AssetDashboardClientProps {
  initialAssets: AssetListResponse;
  /** What `initialAssets` answers. Without it the list loads its first page itself. */
  initialQuery?: ListState<AssetListValues>;
  /** The saved views, and the one the page address or the personal default names. */
  initialListViews?: LoadedListViews<AssetListViewFilters>;
}

/** The column chooser's starting selection, in display order. */
const DEFAULT_VISIBLE_ASSET_COLUMNS = [
  'select',
  'name',
  'client_name',
  'asset_type',
  'agent',
  'patching',
  'coverage',
  'location',
  'actions',
] as const satisfies readonly ColumnKey[];

type ColumnKey =
  | 'select'
  | 'name'
  | 'os'
  | 'serial_number'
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

const columnFilters = {
  name: 'name', asset_tag: 'asset_tag', serial_number: 'serial_number', asset_type: 'type',
  details: 'details', os: 'os', status: 'status', agent: 'agent', agent_status: 'agent',
  patching: 'patching', coverage: 'coverage', client_name: 'clientId', contact_name: 'contact_name',
  held_by: 'held_by', due: 'overdue', manufacturer: 'manufacturer', model: 'model',
  group: 'group', import_source: 'sourceId', location: 'location',
} satisfies Record<Exclude<ColumnKey, 'select' | 'actions'>, keyof AssetListValues>;

function operatingSystem(asset: Asset) {
  const device = asset.workstation ?? asset.server ?? asset.mobile_device;
  return osLabel(device?.os_type, device?.os_version);
}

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
const NO_GROUPS: AssetGroup[] = [];

export default function AssetDashboardClient({ initialAssets, initialQuery, initialListViews }: AssetDashboardClientProps) {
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
  useRegisterUIComponent({
    id: 'asset-dashboard',
    type: 'container',
    label: t('assetDashboardClient.reflection.label', { defaultValue: 'Asset dashboard' })
  });

  const [assetTypeCounts, setAssetTypeCounts] = useState(initialAssets.asset_type_counts);
  const [maintenanceSummaries, setMaintenanceSummaries] = useState<Record<string, ClientMaintenanceSummary>>({});
  const [showMaintenance, setShowMaintenance] = useState(false);
  const [maintenanceLoading, setMaintenanceLoading] = useState(false);

  const { address: openedAddress, views: loadedViews, hasFilters: openedWithFilters } = useOpenedListViews(initialListViews, ASSET_LIST_PARAMS);
  const [opened] = useState(() => openAssetList(loadedViews?.view));
  // F021: status filter + bulk options come from the tenant's status registry.
  const { statuses: assetStatuses } = useAssetStatusRegistry();
  const [visibleColumnIds, setVisibleColumnIds] = useState<ColumnKey[]>(() => assetColumnsFromView(
    opened.columnVisibility,
    opened.columnOrder,
    Object.keys(opened.columnVisibility ?? {}) as ColumnKey[],
    DEFAULT_VISIBLE_ASSET_COLUMNS,
  ));
  const [columnSizing, setColumnSizing] = useState<Record<string, number>>(opened.columnSizing ?? {});
  const [selectedAssetIds, setSelectedAssetIds] = useState<string[]>([]);
  const [isPrintLabelsOpen, setIsPrintLabelsOpen] = useState(false);
  const [isBulkStatusOpen, setIsBulkStatusOpen] = useState(false);
  // F039: bulk assignment only makes sense inside one client — a contact
  // belongs to a client, so a mixed selection has no valid picker.
  const [isBulkAssignOpen, setIsBulkAssignOpen] = useState(false);
  const [bulkContacts, setBulkContacts] = useState<IContact[]>([]);
  // F075: grouping only makes sense inside one client, like assignment.
  const [isBulkGroupOpen, setIsBulkGroupOpen] = useState(false);
  /** Undefined until they are loaded for the first time. */
  const [groupResult, setGroupResult] = useState<{ clientId: string; groups: AssetGroup[] }>();
  const loadedGroups = groupResult?.groups;
  const clientGroups = loadedGroups ?? NO_GROUPS;
  const [bulkGroupId, setBulkGroupId] = useState<string>('');
  const [newGroupName, setNewGroupName] = useState('');
  const [newGroupKind, setNewGroupKind] = useState<AssetGroupKind>('bundle');
  // S36 / F022-F023 (asset-checkout flag): holder/due filters and bulk Check out / Check in. Off: none of this renders.
  const checkoutFlag = useFeatureFlag('asset-checkout', { defaultValue: false });
  const checkoutEnabled = checkoutFlag.enabled === true;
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
  const getAssetStatusLabel = useCallback(
    (status: string) => assetStatusLabel(t, status, assetStatuses),
    [assetStatuses, t]
  );

  const statusFilterOptions = useMemo(
    () => buildAssetStatusOptions(assetStatuses, t),
    [assetStatuses, t]
  );

  const getAssetTypeLabel = useCallback(
    (type: string) => assetTypeLabel(t, type, assetTypeEntries),
    [assetTypeEntries, t]
  );

  const getAgentStatusLabel = useFormatRmmAgentStatus();
  const agentStatusOptions = useRmmAgentStatusOptions();

  // The checkout filters are offered with the flag. While that is still loading they hold on to what
  // the address asks for.
  const offersCheckoutFilters = checkoutEnabled
    || (checkoutFlag.loading && ['holderKind', 'held_by', 'overdue', 'acceptance'].some((key) => openedAddress.has(key)));
  // F075: only offered once the list is narrowed to one client, because a group belongs to a client.
  const offersGroups = clientGroups.length > 0
    || (loadedGroups === undefined && (Boolean(opened.state.values.groupId) || (openedAddress.has('groupId') && openedAddress.has('clientId'))));
  const auditOptions = [
    { value: '', label: t('assetDashboardClient.filters.audit.any', { defaultValue: 'Any audit result' }) },
    { value: 'present', label: t('assetDashboardClient.filters.audit.present', { defaultValue: 'Last audit: present' }) },
    { value: 'missing', label: t('assetDashboardClient.filters.audit.missing', { defaultValue: 'Last audit: missing' }) },
    { value: 'never', label: t('assetDashboardClient.filters.audit.never', { defaultValue: 'Never audited' }) },
    { value: 'stale90', label: t('assetDashboardClient.filters.audit.stale', { defaultValue: 'Not audited in 90 days' }) },
  ] as const;

  const textLabels = {
    name: t('assetDashboardClient.table.name', { defaultValue: 'Name' }),
    asset_tag: t('assetDashboardClient.table.tag', { defaultValue: 'Tag' }),
    serial_number: t('assetDashboardClient.table.serialNumber', { defaultValue: 'Serial number' }),
    manufacturer: t('assetDashboardClient.table.manufacturer', { defaultValue: 'Manufacturer' }),
    model: t('assetDashboardClient.table.model', { defaultValue: 'Model' }),
    location: t('assetDashboardClient.table.location', { defaultValue: 'Location' }),
    contact_name: t('assetDashboardClient.table.assignedTo', { defaultValue: 'Assigned to' }),
    group: t('assetDashboardClient.table.groupName', { defaultValue: 'Group name' }),
    details: t('assetDashboardClient.table.details', { defaultValue: 'Details' }),
    os: t('assetDashboardClient.table.os', { defaultValue: 'Operating system' }),
  };
  const list = useListController({
    id: 'assets',
    search: {
      placeholder: t('assetDashboardClient.filters.searchPlaceholder', {
        defaultValue: 'Search by name, tag, serial number, or source ID'
      }),
    },
    filters: [
      textFilter({ key: 'sourceId', name: t('assetDashboardClient.filters.sourceIdPlaceholder', { defaultValue: 'Source ID' }) }),
      multiSelectFilter({
        key: 'status',
        name: t('assetDashboardClient.filters.status', { defaultValue: 'Status' }),
        options: statusFilterOptions.map(({ value }) => ({ value, label: getAssetStatusLabel(value) })),
      }),
      ...(offersGroups ? [selectFilter({
        key: 'groupId',
        name: t('assetDashboardClient.table.group', { defaultValue: 'Group' }),
        options: [
          { value: '', label: t('assetDashboardClient.filters.allGroups', { defaultValue: 'All groups' }) },
          ...clientGroups.map((group) => ({ value: group.group_id, label: group.name })),
        ],
        optionsLoadLater: true,
        all: '',
      })] : []),
      selectFilter({
        key: 'ownership',
        name: t('assetForm.fields.ownership', { defaultValue: 'Ownership' }),
        options: [
          { value: '', label: t('assetDashboardClient.filters.ownership.any', { defaultValue: 'Any ownership' }) },
          { value: 'client', label: t('assetDashboardClient.filters.ownership.client', { defaultValue: 'Client-owned' }) },
          { value: 'msp', label: t('assetDashboardClient.filters.ownership.msp', { defaultValue: 'MSP-owned' }) },
        ],
        all: '',
      }),
      selectFilter({
        key: 'custody',
        name: t('custody.card.title', { defaultValue: 'Custody' }),
        options: [
          { value: '', label: t('assetDashboardClient.filters.custody.any', { defaultValue: 'Any custody' }) },
          { value: 'yes', label: t('assetDashboardClient.filters.custody.inCustody', { defaultValue: 'In MSP custody' }) },
          { value: 'no', label: t('assetDashboardClient.filters.custody.notInCustody', { defaultValue: 'Not in MSP custody' }) },
        ],
        all: '',
      }),
      ...(offersCheckoutFilters ? [
        textFilter({ key: 'held_by', name: t('assetDashboardClient.table.heldBy', { defaultValue: 'Held by' }) }),
        selectFilter({
          key: 'holderKind',
          name: t('checkoutLedger.columns.holder', { defaultValue: 'Holder' }),
          options: [
            { value: '', label: t('assetDashboardClient.filters.holderKind.any', { defaultValue: 'Any holder' }) },
            ...DEFAULT_CHECKOUT_HOLDER_KINDS.map((kind) => ({ value: kind, label: holderKindLabel(t, kind) })),
          ],
          all: '',
        }),
        toggleFilter({ key: 'overdue', name: t('assetDashboardClient.filters.overdue.overdue', { defaultValue: 'Overdue' }) }),
        selectFilter({
          key: 'acceptance',
          name: t('checkoutLedger.filters.acceptance', { defaultValue: 'Acceptance' }),
          options: [
            { value: '', label: t('assetDashboardClient.filters.acceptance.any', { defaultValue: 'Any acceptance' }) },
            ...(['pending', 'accepted', 'declined', 'not_required'] as const).map((state) => ({
              value: state,
              label: acceptanceStateLabel(t, state),
            })),
          ],
          all: '',
        }),
      ] as const : []),
      {
        ...selectFilter({
          key: 'audit',
          name: t('assetAudits.columns.audit', { defaultValue: 'Audit' }),
          options: auditOptions,
          all: '',
        }),
        // The options name the filter themselves.
        chipText: (value) => auditOptions.find((option) => option.value === value)?.label ?? value,
      },
      multiSelectFilter({
        key: 'type',
        name: t('assetDashboardClient.filters.type', { defaultValue: 'Type' }),
        options: typeFilterOptions.map((type) => ({ value: type, label: getAssetTypeLabel(type) })),
      }),
      multiSelectFilter({
        key: 'agent',
        name: t('assetDashboardClient.filters.agent', { defaultValue: 'Agent' }),
        options: [
          ...agentStatusOptions.map(({ value }) => ({ value, label: getAgentStatusLabel(value) })),
          { value: 'managed', label: t('assetDashboardClient.filters.rmmManaged.managed', { defaultValue: 'RMM managed' }) },
          { value: 'unmanaged', label: t('assetDashboardClient.filters.rmmManaged.unmanaged', { defaultValue: 'Not managed' }) },
        ],
      }),
      ...ASSET_TEXT_FILTERS.map(key => textFilter({ key, name: textLabels[key] })),
      selectFilter({
        key: 'coverage', name: t('assetDashboardClient.table.coverage', { defaultValue: 'Coverage' }), all: '',
        options: [
          { value: '', label: t('assetDashboardClient.filters.anyCoverage', { defaultValue: 'Any coverage' }) },
          { value: 'covered', label: t('assetDashboardClient.filters.covered', { defaultValue: 'Under warranty' }) },
          { value: 'expired', label: t('assetDashboardClient.filters.expired', { defaultValue: 'Expired' }) },
          { value: 'missing', label: t('assetCells.coverage.noWarrantyDate', { defaultValue: 'no warranty date' }) },
        ],
      }),
      selectFilter({
        key: 'patching', name: t('assetDashboardClient.table.patching', { defaultValue: 'Patching' }), all: '',
        options: [
          { value: '', label: t('assetDashboardClient.filters.anyPatch', { defaultValue: 'Any patch state' }) },
          { value: 'failed', label: t('assetDashboardClient.filters.failed', { defaultValue: 'Failed' }) },
          { value: 'pending', label: t('assetDashboardClient.filters.pending', { defaultValue: 'Pending' }) },
          { value: 'current', label: t('assetDashboardClient.filters.current', { defaultValue: 'Up to date' }) },
          { value: 'missing', label: t('assetDashboardClient.filters.noPatchData', { defaultValue: 'No patch data' }) },
        ],
      }),
      clientFilter({ key: 'clientId', name: t('assetDashboardClient.filters.client.placeholder', { defaultValue: 'Client' }) }),
    ],
    defaultSort: DEFAULT_ASSET_LIST_SORT,
    pageSize: DEFAULT_ASSET_PAGE_SIZE,
    preset: { values: opened.state.values, sort: opened.sort, pageSize: opened.pageSize },
    fetch: async (query, { signal }) => {
      const response = unwrapAssetActionResult(await listAssets(assetListQuery(query)));
      if (!signal.aborted) setAssetTypeCounts(response.asset_type_counts);
      return { rows: response.assets, total: response.total };
    },
    initial: initialQuery && { rows: initialAssets.assets, total: initialAssets.total, query: initialQuery },
    address: { keep: [LIST_VIEW_URL_PARAM] },
  });
  const { rows: assets, total: totalAssets, refresh: refreshAssets, recordHref, setFilter } = list;
  const { clientId: filteredClientId, groupId: groupFilter, type: typeFilters } = list.query.values;
  const loading = list.loading || maintenanceLoading;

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

  const openAssetRecordPage = useCallback((assetId: string, options?: { newTab?: boolean }) => {
    const url = `/msp/assets/${assetId}`;
    if (options?.newTab) {
      if (typeof window !== 'undefined') {
        window.open(url, '_blank', 'noopener,noreferrer');
      }
      return;
    }

    if (typeof window === 'undefined') return;
    window.location.assign(recordHref(url));
  }, [recordHref]);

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

  useEffect(() => {
    if (!showMaintenance) return;
    let cancelled = false;
    const clientIds = [...new Set(assets.map(asset => asset.client_id).filter((id): id is string => Boolean(id)))];
    setMaintenanceLoading(true);
    void (async () => {
      try {
        const summaries = clientIds.length ? unwrapAssetActionResult(await getClientMaintenanceSummaries(clientIds)) : {};
        if (!cancelled) setMaintenanceSummaries(summaries);
      } catch (error) {
        if (!cancelled) setMaintenanceSummaries({});
        console.error('Error loading maintenance summaries:', error);
      } finally {
        if (!cancelled) setMaintenanceLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [assets, showMaintenance]);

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

  const selectedAssetIdSet = useMemo(() => new Set(selectedAssetIds), [selectedAssetIds]);
  const isAllSelected = assets.length > 0 && assets.every(asset => selectedAssetIdSet.has(asset.asset_id));
  const isIndeterminate = !isAllSelected && assets.some(asset => selectedAssetIdSet.has(asset.asset_id));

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
      const pageClients = new Map(assets.map(asset => [asset.asset_id, asset.client_id]));
      let changed = false;
      for (const id of selectedAssetIds) {
        const known = prev[id];
        const clientId = pageClients.get(id) ?? known;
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
      const ids = new Set(prev);
      for (const asset of assets) {
        if (isAllSelected) ids.delete(asset.asset_id);
        else ids.add(asset.asset_id);
      }
      return Array.from(ids);
    });
  }, [assets, isAllSelected]);

  const preparePrintAssets = useCallback(async () => {
    const selectedAssetSet = new Set(selectedAssetIds);

    if (selectedAssetIds.length > 0) {
      const loadedSelectedAssets = assets.filter((asset) => selectedAssetSet.has(asset.asset_id));

      if (loadedSelectedAssets.length === selectedAssetIds.length) {
        setPrintAssets(loadedSelectedAssets);
        return;
      }
    }

    const response = unwrapAssetActionResult(await listAssets({
      ...assetListQuery(list.query),
      page: 1,
      limit: Math.max(totalAssets, list.query.pageSize, ASSETS_PRINT_PAGE_SIZE),
    }));

    setPrintAssets(selectedAssetIds.length > 0
      ? response.assets.filter((asset) => selectedAssetSet.has(asset.asset_id))
      : response.assets);
  }, [assets, list.query, selectedAssetIds, totalAssets]);

  const handleAssetAdded = useCallback(() => {
    refreshAssets();
  }, [refreshAssets]);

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
    const clientId = singleClientSelectionId ?? filteredClientId;
    if (!clientId) {
      setGroupResult(undefined);
      return;
    }
    let mounted = true;
    void (async () => {
      const result = await listAssetGroups(clientId);
      if (mounted) setGroupResult({ clientId, groups: Array.isArray(result) ? result : [] });
    })();
    return () => {
      mounted = false;
    };
  }, [singleClientSelectionId, filteredClientId, isBulkGroupOpen]);

  // The group select only renders while a client is in scope. Without this a
  // filter picked and then orphaned by clearing the selection kept filtering
  // the list from a control nobody could see.
  useEffect(() => {
    const clientId = singleClientSelectionId ?? filteredClientId;
    if (groupFilter && (!clientId || (groupResult?.clientId === clientId &&
      !groupResult.groups.some((group) => group.group_id === groupFilter)))) {
      setFilter('groupId', '');
    }
  }, [groupResult, singleClientSelectionId, filteredClientId, groupFilter, setFilter]);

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

  const custodyBadges = useCustodyBadges(useMemo(() => assets.map((a) => a.asset_id), [assets]));
  const rmaBadges = useRmaBadges(useMemo(() => assets.map((a) => a.asset_id), [assets]));

  const baseColumnLibrary: Record<ColumnKey, ColumnDefinition<Asset>> = useMemo(() => ({
    select: {
      dataIndex: 'select',
      sortable: false,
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
      keep: 'always',
      width: '205px',
      title: t('assetDashboardClient.table.name', { defaultValue: 'Name' }),
      render: (_value: unknown, record: Asset) => (
        <div className="truncate" title={record.name}>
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
          <CustodyBadge id={`asset-custody-badge-${record.asset_id}`} badge={custodyBadges.get(record.asset_id)} />
          <RmaBadge id={`asset-rma-badge-${record.asset_id}`} badge={rmaBadges.get(record.asset_id)} />
        </div>
      )
    },
    serial_number: {
      dataIndex: 'serial_number',
      title: textLabels.serial_number,
      render: (value: unknown) => <span className="font-mono">{String(value || '—')}</span>
    },
    os: {
      dataIndex: 'os',
      title: textLabels.os,
      width: '220px',
      render: (_: unknown, record: Asset) => operatingSystem(record) ?? '—'
    },
    agent: {
      id: 'agent',
      dataIndex: 'agent_status',
      keep: 2,
      title: t('assetDashboardClient.table.agent', { defaultValue: 'Agent' }),
      render: (_: unknown, record: Asset) => <AssetAgentCell compact asset={record} now={Date.now()} />
    },
    patching: {
      dataIndex: 'patching',
      keep: 9,
      title: t('assetDashboardClient.table.patching', { defaultValue: 'Patching' }),
      render: (_: unknown, record: Asset) => <AssetPatchingCell compact asset={record} now={Date.now()} />
    },
    coverage: {
      dataIndex: 'coverage',
      keep: 8,
      title: t('assetDashboardClient.table.coverage', { defaultValue: 'Coverage' }),
      render: (_: unknown, record: Asset) => (
        <AssetCoverageCell compact asset={record} now={Date.now()} statuses={assetStatuses} />
      )
    },
    asset_tag: {
      dataIndex: 'asset_tag',
      keep: 10,
      title: t('assetDashboardClient.table.tag', { defaultValue: 'Tag' }),
      render: (value: unknown) => (
        <span className="font-mono text-sm text-gray-600">{value as string}</span>
      )
    },
    asset_type: {
      dataIndex: 'asset_type',
      keep: 7,
      title: t('assetDashboardClient.table.type', { defaultValue: 'Type' }),
      render: (value: string) => (
        <div className="flex items-center gap-2">
          <div className="shrink-0">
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
      keep: 16,
      title: t('assetDashboardClient.table.details', { defaultValue: 'Details' }),
      render: (_: unknown, record: Asset) => (
        <span className="text-sm text-gray-600">{renderAssetDetails(record)}</span>
      )
    },
    status: {
      dataIndex: 'status',
      keep: 3,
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
      keep: 2,
      title: t('assetDashboardClient.table.agentStatus', { defaultValue: 'Agent status' }),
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
      keep: 1,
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
      keep: 6,
      title: t('assetDashboardClient.table.assignedTo', { defaultValue: 'Assigned to' }),
      render: (value: unknown) => (
        <span className="text-sm font-medium text-gray-700">{(value as string) || t('common.states.none', { defaultValue: 'None' })}</span>
      )
    },
    // S36 (asset-checkout flag): replaces contact_name. Held by shows the holder chip for every kind and, for an
    // asset holder, the effective contact the engine keeps on assets.contact_name_id/contact_name (A5).
    held_by: {
      dataIndex: 'held_by',
      keep: 4,
      title: t('assetDashboardClient.table.heldBy', { defaultValue: 'Held by' }),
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
      keep: 5,
      title: t('assetDashboardClient.table.due', { defaultValue: 'Due' }),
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
      keep: 14,
      title: t('assetDashboardClient.table.group', { defaultValue: 'Group' }),
      render: (_: unknown, record: Asset) => (
        <span className="text-sm font-medium text-gray-700">
          {record.group?.name || t('common.states.none', { defaultValue: 'None' })}
        </span>
      )
    },
    import_source: {
      dataIndex: 'import_source',
      keep: 15,
      title: t('assetDashboardClient.table.importSource', { defaultValue: 'Import source' }),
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
      keep: 13,
      title: t('assetDashboardClient.table.manufacturer', { defaultValue: 'Manufacturer' }),
      render: (value: unknown) => (
        <span className="text-sm font-medium text-gray-700">{(value as string) || t('common.states.none', { defaultValue: 'None' })}</span>
      )
    },
    model: {
      dataIndex: 'model',
      keep: 12,
      title: t('assetDashboardClient.table.model', { defaultValue: 'Model' }),
      render: (value: unknown) => (
        <span className="text-sm font-medium text-gray-700">{(value as string) || t('common.states.none', { defaultValue: 'None' })}</span>
      )
    },
    location: {
      dataIndex: 'location',
      keep: 11,
      title: t('assetDashboardClient.table.location', { defaultValue: 'Location' }),
      render: (value: unknown) => (
        <span className="text-sm font-medium text-gray-700">{(value as string) || t('common.states.none', { defaultValue: 'None' })}</span>
      )
    },
    actions: {
      sortable: false,
      dataIndex: 'actions',
      title: t('assetDashboardClient.table.actions', { defaultValue: 'Actions' }),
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
                  window.location.assign(recordHref(`/msp/assets/${record.asset_id}`));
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
                    window.location.assign(`/msp/assets/${record.asset_id}/edit`);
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
              <Plus className="h-4 w-4 mr-toolbar" />
              {t('assetDashboardClient.actions.createTicket', { defaultValue: 'Add ticket' })}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )
    }
  }), [
    t,
    textLabels.serial_number,
    textLabels.os,
    isAllSelected,
    isIndeterminate,
    rangeSelect,
    toggleSelectAll,
    getAssetTypeIcon,
    renderAssetDetails,
    openAssetRecordPage,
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
    // A saved view shows the columns it names.
    if (!checkoutEnabled || loadedViews?.view) return;
    // Flag turned on: show Held by and Due by default, right after Client.
    setVisibleColumnIds((prev) => {
      if (prev.includes('held_by') && prev.includes('due')) return prev;
      const withoutHeld = prev.filter((key) => key !== 'held_by' && key !== 'due' && key !== 'contact_name');
      const anchor = ['client_name', 'name'].map((key) => withoutHeld.findIndex((column) => column === key)).find((index) => index !== -1);
      const actionsIndex = withoutHeld.indexOf('actions');
      const at = anchor !== undefined ? anchor + 1 : actionsIndex === -1 ? withoutHeld.length : actionsIndex;
      return [...withoutHeld.slice(0, at), 'held_by', 'due', ...withoutHeld.slice(at)];
    });
  }, [checkoutEnabled, loadedViews]);

  const allColumnIds = useMemo(() => Object.keys(columnLibrary) as ColumnKey[], [columnLibrary]);
  const defaultColumns = useMemo(() => {
    const keys: ColumnKey[] = [...DEFAULT_VISIBLE_ASSET_COLUMNS];
    if (checkoutEnabled) keys.splice(keys.indexOf('client_name') + 1, 0, 'held_by', 'due');
    return keys;
  }, [checkoutEnabled]);
  const configurable = useMemo(() => allColumnIds.filter(key => key !== 'select' && key !== 'actions'), [allColumnIds]);
  const visible = useMemo(() => {
    const chosen = visibleColumnIds.filter((key): key is typeof configurable[number] =>
      key !== 'select' && key !== 'actions' && configurable.includes(key));
    return chosen.length ? chosen : ['name'] as const;
  }, [visibleColumnIds, configurable]);
  const ordered = useMemo<ColumnKey[]>(() => ['select', ...visible, 'actions'], [visible]);
  const columns = useMemo(() => ordered.map(key => columnLibrary[key]), [ordered, columnLibrary]);
  const filtersByKey = new Map(list.filters.map(bound => [bound.filter.key, bound]));

  // ── Named list views ──────────────────────────────────────────────────────
  const listViewLive = useMemo<AssetListLiveState>(() => ({
    filters: toAssetViewFilters(list.query.values),
    sort: list.query.sort ?? DEFAULT_ASSET_LIST_SORT,
    pageSize: list.query.pageSize,
    columnSizing,
    ...assetColumnsToView(ordered, allColumnIds),
  }), [list.query, columnSizing, ordered, allColumnIds]);

  const { searchClients } = useClientPickerSearch();
  const [verifiedClientIds, setVerifiedClientIds] = useState<ReadonlySet<string> | undefined>(undefined);
  const [savedViewClientsChecked, setSavedViewClientsChecked] = useState(false);
  const checkedClientIdsRef = useRef<Set<string>>(new Set());

  const assetListViewAdapter = useMemo(() => createAssetListViewAdapter({
    defaultPageSize: DEFAULT_ASSET_PAGE_SIZE,
    defaultColumns: assetColumnsToView(defaultColumns, allColumnIds),
    knownClientIds: verifiedClientIds,
  }), [allColumnIds, verifiedClientIds, defaultColumns]);

  const listViews = useListViews({
    adapter: assetListViewAdapter,
    live: listViewLive,
    searchText: list.search?.draft ?? '',
    // A view replaces the whole filter set; search text is not part of it.
    onApply: (next: AssetListLiveState, { viewId }: { viewId: string | null }) => {
      list.applyView(
        { values: assetListValues(next.filters), sort: next.sort, pageSize: next.pageSize },
        listViewParam(viewId, listViews.defaultViewId ?? loadedViews?.collection.defaultViewId),
      );
      setColumnSizing(next.columnSizing ?? {});
      setVisibleColumnIds(assetColumnsFromView(
        next.columnVisibility,
        next.columnOrder,
        allColumnIds,
        DEFAULT_VISIBLE_ASSET_COLUMNS,
      ));
    },
    // The list writes the address, `?view=` included, so a view and its filters go there in one step.
    ownsUrl: true,
    urlHasExplicitState: openedWithFilters,
    initial: loadedViews,
    // Hold off applying a view until the client ids it references are checked.
    ready: savedViewClientsChecked,
  });

  // Saved views reference clients by id. Validate only those ids (by id, on the
  // server) instead of loading the tenant's whole client table, so a view that
  // points at a deleted client still drops that filter.
  useEffect(() => {
    if (listViews.isLoading) return;
    const referenced = new Set<string>();
    [...listViews.views, ...(loadedViews?.view ? [loadedViews.view] : [])].forEach((view) => {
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
  }, [listViews.isLoading, listViews.views, loadedViews, searchClients]);

  const printColumns = useMemo(() => (
    createPrintColumnsFromColumnDefinitions(Object.values(columnLibrary), {
      excludeColumnKeys: ['select', 'actions'],
      emptyValue: t('assetDashboardClient.print.emptyValue', { defaultValue: '-' }),
      renderers: {
        name: (asset) => asset.name,
        os: (asset) => operatingSystem(asset) ?? '—',
        serial_number: (asset) => asset.serial_number ?? '—',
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
  const [isLabelIntakeOpen, setIsLabelIntakeOpen] = useState(false);

  const { triggerPrint: triggerPrintAssets, isPreparing: isPreparingAssetPrint } = usePrintAction({
    onBeforePrint: preparePrintAssets,
    onAfterPrint: () => setPrintAssets([]),
  });

  return (
    <ListPage className="relative">
      <ListPageHeading
        title={t('assetDashboardClient.title', { defaultValue: 'Asset workspace' })}
        actions={
          <ListPageActions id="assets-page" controls={
            <ShareActionsMenu
              id="assets-share-actions"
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
          } secondary={[
            {
              id: 'refresh-assets-button',
              icon: RefreshCw,
              label: t('assetDashboardClient.actions.refreshData', { defaultValue: 'Refresh data' }),
              onSelect: () => { void handleAssetAdded(); },
            },
            ...(canCreate ? [
              {
                id: 'full-add-asset-button',
                label: t('assetDashboardClient.actions.fullAdd', { defaultValue: 'Full add' }),
                href: '/msp/assets/new',
              },
              {
                id: 'label-first-asset-intake-button',
                label: t('labelFirstIntake.start', { defaultValue: 'Label-first intake' }),
                onSelect: () => setIsLabelIntakeOpen(true),
              },
            ] : []),
          ]} primary={canCreate && <QuickAddAsset onAssetAdded={() => { void handleAssetAdded(); }} />} />
        }
      />
      {canCreate && <LabelFirstAssetIntake isOpen={isLabelIntakeOpen} onClose={() => setIsLabelIntakeOpen(false)} />}

      <ListCard>
        <ListToolbarSurface {...withDataAutomationId({ id: 'asset-toolbar-card' })}>
          <ListFilterToolbar
            compact
            panelFilterKeys={list.filters.map(({ filter }) => filter.key).filter(key => !ASSET_TEXT_FILTERS.some(textKey => textKey === key))}
            controller={list}
            end={
              <>
                <TableColumnChooser
                  id="column"
                  columns={configurable.map(key => ({ key, label: String(columnLibrary[key].title) }))}
                  visible={visible}
                  onChange={keys => setVisibleColumnIds(['select', ...keys, 'actions'])}
                  onReset={() => { setVisibleColumnIds(defaultColumns); setColumnSizing({}); }}
                />
                <ListViewPicker id="assets-view-picker" controller={keepSavedViewsInAddress(listViews, list)} />
              </>
            }
          />
        </ListToolbarSurface>

        <ListCardBody className="space-y-block">
          <div className="flex flex-wrap items-center gap-toolbar">
            {list.loading && <RefreshCw aria-hidden className="h-3.5 w-3.5 animate-spin" />}
            <span className="text-sm font-semibold tabular-nums" aria-live="polite">
              {t('assetDashboardClient.print.subtitle', { count: totalAssets, defaultValue: '{{count}} assets' })}
            </span>
            <AssetTypeBreakdownCard
              getTypeLabel={getAssetTypeLabel}
              counts={assetTypeCounts}
              activeTypes={typeFilters}
              onSelectType={(slug) => setFilter('type', typeFilters.includes(slug) ? typeFilters.filter((type) => type !== slug) : [...typeFilters, slug])}
            />

            <Button
              id="asset-maintenance-toggle"
              variant="ghost"
              size="xs"
              className="ml-auto gap-label"
              aria-expanded={showMaintenance}
              onClick={() => setShowMaintenance(open => !open)}
            >
              {t('assetDashboardClient.maintenanceSummary', { defaultValue: 'Maintenance' })}
              <ChevronDown className={`h-4 w-4 ${showMaintenance ? 'rotate-180' : ''}`} />
            </Button>
          </div>
          {showMaintenance && (
            <div className="grid grid-cols-1 lg:grid-cols-4 gap-block" {...withDataAutomationId({ id: 'asset-metrics-strip' })}>
              <SummaryTile
                id="metric-total-assets"
                title={t('assetDashboardClient.metrics.totalAssets.title', { defaultValue: 'Total assets' })}
                helper={t('assetDashboardClient.metrics.filteredView.helper', { defaultValue: 'Matching active filters' })}
                icon={<Boxes className="h-4 w-4 text-blue-500" />}
                value={totalAssets}
                isLoading={loading}
              />
              <SummaryTile
                id="metric-active-schedules"
                title={t('assetDashboardClient.metrics.activeSchedules.title', { defaultValue: 'Active schedules' })}
                helper={t('assetDashboardClient.metrics.activeSchedules.helper', { defaultValue: 'Lifecycle automation' })}
                icon={<TrendingUp className="h-4 w-4 text-emerald-500" />}
                value={maintenanceStats.totalSchedules}
                isLoading={loading}
              />
              <SummaryTile
                id="metric-overdue-maintenance"
                title={t('assetDashboardClient.metrics.overdueMaintenance.title', { defaultValue: 'Maintenance overdue' })}
                helper={t('assetDashboardClient.metrics.overdueMaintenance.helper', { defaultValue: 'Needs attention' })}
                icon={<AlertTriangle className="h-4 w-4 text-amber-500" />}
                value={maintenanceStats.overdueMaintenances}
                isLoading={loading}
              />
              <SummaryTile
                id="metric-upcoming-maintenance"
                title={t('assetDashboardClient.metrics.upcomingMaintenance.title', { defaultValue: 'Upcoming maintenance' })}
                helper={t('assetDashboardClient.metrics.upcomingMaintenance.helper', { defaultValue: 'Next 30 days' })}
                icon={<Clock className="h-4 w-4 text-violet-500" />}
                value={maintenanceStats.upcomingMaintenances}
                isLoading={loading}
              />
            </div>
          )}

        <ShortcutActiveRegion id="assets-shortcut-region" className="outline-none">
          <DataTable
            id="asset-table"
            {...list.table}
            columns={columns}
            compact
            persistPageSize={false}
            showPageSizeChoice
            headerAction={id => {
              if (id === 'select' || id === 'actions') return null;
              const bound = filtersByKey.get(columnFilters[id as keyof typeof columnFilters]);
              return bound && <TableColumnFilter bound={bound} columnId={id} />;
            }}
            pagination
            onRowClick={(asset) => openAssetRecordPage(asset.asset_id)}
            columnSizing={columnSizing}
            onColumnSizingChange={setColumnSizing}
          />
        </ShortcutActiveRegion>
        {!list.loading && assets.length === 0 && (
          <div role="status" className="py-list-y text-center text-sm text-[rgb(var(--color-text-500))]">
            {t('assetDashboardClient.noResults', { defaultValue: 'No assets match this view.' })}
            {list.isFiltered && (
              <Button id="asset-empty-clear-filters" variant="link" size="xs" onClick={list.reset}>
                {t('assetDashboardClient.clearFilters', { defaultValue: 'Clear filters' })}
              </Button>
            )}
          </div>
        )}
        <div className="app-print-root app-print-only">
          <PrintableTable
            title={selectedAssetIds.length > 0
              ? t('assetDashboardClient.print.selectedTitle', {
                  count: selectedAssetIds.length,
                  defaultValue: 'Selected assets',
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
        </ListCardBody>
      </ListCard>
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
          <FormActions
            id="bulk-group"
            cancelId="bulk-group-cancel"
            saveId="bulk-group-apply"
            mode="create"
            isSaving={bulkActionLoading}
            saveDisabled={!bulkGroupId && !newGroupName.trim()}
            onCancel={() => setIsBulkGroupOpen(false)}
            onSave={() => { void handleBulkAddToGroup(); }}
          />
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
        getTypeLabel={getAssetTypeLabel}
        hasActiveFilters={list.isFiltered}
        onClose={() => setIsCommandPaletteOpen(false)}
        onSelectAsset={handleCommandSelectAsset}
        onCreateAsset={triggerQuickAdd}
        onRefreshData={() => { void handleAssetAdded(); }}
        onClearFilters={list.reset}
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
                t('assetDetailHeader.values.unknownClient', { defaultValue: 'Unknown client' }),
            }
          : undefined,
        assetId: ticketDialogAsset?.asset_id,
        assetName: ticketDialogAsset?.name,
      })}
    </ListPage>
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
    <Card className="p-tile" {...withDataAutomationId({ id })}>
      <div className="flex items-center gap-block">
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
