'use client';

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import useSWR, { unstable_serialize, useSWRConfig } from 'swr';
import type { Asset, AssetAssociation, AssetListResponse } from '@alga-psa/types';
import { listEntityAssets, createAssetAssociation, removeAssetAssociation, listAssets, getAssetSurfaceAccess, linkAssetToTicket } from '../actions/assetActions';
import { entityAssetsCacheKey } from '../lib/assetCacheKeys';
import { isAssetActionError, unwrapAssetActionResult } from '../actions/assetActionErrors';
import { loadAssetDetailDrawerData } from '../actions/assetDrawerActions';
import { Button } from '@alga-psa/ui/components/Button';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import CustomSelect, { SelectOption } from '@alga-psa/ui/components/CustomSelect';
import { toast } from 'react-hot-toast';
import { handleError } from '@alga-psa/ui/lib/errorHandling';
import { ReflectionContainer } from '@alga-psa/ui/ui-reflection/ReflectionContainer';
import { RmmStatusIndicator } from './RmmStatusIndicator';
import { RemoteAccessButton } from './RemoteAccessButton';
import { hasRemoteAccessLinks } from '../actions/remoteAccessLinkActions';
import { SearchInput } from '@alga-psa/ui/components/SearchInput';
import Pagination from '@alga-psa/ui/components/Pagination';
import { CustodyBadge, useCustodyBadges } from './custody/CustodyBadge';
import { RmaBadge, useRmaBadges } from './warranty/RmaBadge';
import { AssetDetailDrawerClient } from './AssetDetailDrawerClient';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Monitor, Server, Smartphone, Printer, Network, Boxes } from 'lucide-react';
import { getIconComponent } from '@alga-psa/ui/components/IconPicker';
import { useAssetStatusLabel } from '../lib/assetStatus';
import { isBuiltinAssetTypeSlug } from '../lib/assetTypeAttributes';
import { assetTypeLabel, useAssetTypeRegistry } from './shared/useAssetTypeOptions';
import { ContentCard } from '@alga-psa/ui/components';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
    ASSET_DRAWER_TABS,
    type AssetDrawerTab,
    type AssetDrawerServerData,
    tabToPanelParam,
} from './AssetDetailDrawer.types';

const hasCustomType = (asset: Asset) => !!asset.asset_type && !isBuiltinAssetTypeSlug(asset.asset_type);

interface AssociatedAssetsProps {
    id: string;
    entityId: string;
    entityType: 'ticket' | 'project';
    clientId: string;
    defaultBoardId?: string;
    /** Server-started associated-assets promise; skips the mount fetch when provided. */
    initialAssets?: Promise<Asset[]>;
    /** List associations without add/remove (for example on an ended co-managed workspace). */
    readOnly?: boolean;
}

interface SelectedAsset {
    asset: Asset;
    relationshipType: 'affected' | 'related';
}

export default function AssociatedAssets({ id, entityId, entityType, clientId, defaultBoardId,
    initialAssets, readOnly = false,
}: AssociatedAssetsProps) {
    const { t } = useTranslation('msp/assets');
    const [hasTemplateLinks, setHasTemplateLinks] = useState(false);
    useEffect(() => { void hasRemoteAccessLinks().then((result) => setHasTemplateLinks(result === true)).catch(() => setHasTemplateLinks(false)); }, []);
    const [isAddDialogOpen, setIsAddDialogOpen] = useState(false);
    // Single source of truth for the linked-assets list. Other surfaces (e.g.
    // Receive equipment) revalidate it via matchEntityAssetsCacheKeys.
    const key = entityAssetsCacheKey(entityType, entityId);
    const serializedKey = unstable_serialize(key);
    const { cache } = useSWRConfig();
    const cachedState = cache.get(serializedKey);
    const initialized = cachedState?.data !== undefined;
    // A remount may inherit an in-flight read even before it has cached data.
    const bootstrap = useRef({ key: serializedKey, used: initialized || !!cachedState?.isValidating });
    if (bootstrap.current.key !== serializedKey) bootstrap.current = { key: serializedKey, used: initialized || !!cachedState?.isValidating };
    // An unused streamed promise can still reject after a cache-backed remount.
    useEffect(() => { if (initialAssets) void Promise.resolve(initialAssets).catch(() => {}); }, [initialAssets]);
    const { data: linkedAssets, error: linkedAssetsError, mutate: revalidateLinkedAssets } = useSWR<Asset[]>(
        key,
        async () => {
            if (!bootstrap.current.used && initialAssets) {
                bootstrap.current.used = true;
                // React Flight thenables need Promise normalization.
                return unwrapAssetActionResult(await Promise.resolve(initialAssets));
            }
            bootstrap.current.used = true;
            return unwrapAssetActionResult(await listEntityAssets(entityId, entityType));
        },
        { revalidateOnMount: initialAssets ? !initialized : undefined, revalidateOnFocus: false, shouldRetryOnError: false }
    );

    useEffect(() => {
        if (!linkedAssetsError) return;
        handleError(linkedAssetsError, t('associatedAssets.errors.loadAssociatedAssets', {
            defaultValue: 'Failed to load associated assets'
        }));
    }, [linkedAssetsError, t]);

    const associatedAssets = useMemo<AssetAssociation[]>(
        () => (linkedAssets ?? []).map((asset): AssetAssociation => ({
            tenant: asset.tenant,
            asset_id: asset.asset_id,
            entity_id: entityId,
            entity_type: entityType,
            relationship_type: 'affected',
            created_by: 'system',
            created_at: new Date().toISOString(),
            asset,
        })),
        [linkedAssets, entityId, entityType]
    );
    // Already-linked IDs are filtered out of the "available" list.
    const associatedAssetIds = useMemo(
        () => new Set((linkedAssets ?? []).map((a) => a.asset_id)),
        [linkedAssets]
    );
    const isLoading = linkedAssets === undefined && !linkedAssetsError;
    const loadAssociatedAssets = () => revalidateLinkedAssets();

    // Multi-select state for asset selection
    const [selectedAssets, setSelectedAssets] = useState<Map<string, SelectedAsset>>(new Map());
    const [defaultRelationshipType, setDefaultRelationshipType] = useState<'affected' | 'related'>('affected');

    // Pagination and search state for asset selection
    const [availableAssets, setAvailableAssets] = useState<Asset[]>([]);
    const [totalAssets, setTotalAssets] = useState(0);
    const [currentPage, setCurrentPage] = useState(1);
    const [pageSize] = useState(10);
    const [searchTerm, setSearchTerm] = useState('');
    const [isLoadingAssets, setIsLoadingAssets] = useState(false);

    // Both linked rows and the Add asset dialog need custom names from the registry.
    const needsTypeRegistry = linkedAssets?.some(hasCustomType) || availableAssets.some(hasCustomType);
    const assetTypeEntries = useAssetTypeRegistry(needsTypeRegistry);

    // Asset detail drawer state
    const [drawerAssetId, setDrawerAssetId] = useState<string | null>(null);
    const [isDrawerOpen, setIsDrawerOpen] = useState(false);
    const [activeDrawerTab, setActiveDrawerTab] = useState<AssetDrawerTab>(ASSET_DRAWER_TABS.OVERVIEW);
    const [drawerData, setDrawerData] = useState<AssetDrawerServerData>({ asset: null });
    const [drawerError, setDrawerError] = useState<string | null>(null);
    const [drawerLoading, setDrawerLoading] = useState(false);
    const lastRequestIdRef = useRef<number>(0);

    const getAssetStatusLabel = useAssetStatusLabel();

    const getAssetTypeLabel = (type: string) => assetTypeLabel(t, type, assetTypeEntries);

    const getRelationshipTypeLabel = (type: string) =>
        t(`associatedAssets.relationshipTypes.${type}`, {
            defaultValue: type.charAt(0).toUpperCase() + type.slice(1)
        });

    // Separate from lastRequestIdRef (drawer): only the newest picker request may write state.
    const availableAssetsRequestIdRef = useRef(0);

    const loadAvailableAssets = useCallback(async () => {
        const requestId = ++availableAssetsRequestIdRef.current;
        try {
            setIsLoadingAssets(true);
            const response: AssetListResponse = unwrapAssetActionResult(await listAssets({
                client_id: clientId,
                page: currentPage,
                limit: pageSize,
                search: searchTerm || undefined
            }));
            if (requestId !== availableAssetsRequestIdRef.current) return;
            // Filter out already-associated assets
            const filteredAssets = response.assets.filter(
                asset => !associatedAssetIds.has(asset.asset_id)
            );
            setAvailableAssets(filteredAssets);
            // Adjust total count (approximate - server-side filtering would be more accurate)
            setTotalAssets(Math.max(0, response.total - associatedAssetIds.size));
        } catch (error) {
            if (requestId !== availableAssetsRequestIdRef.current) return;
            handleError(error, t('associatedAssets.errors.loadAvailableAssets', {
                defaultValue: 'Failed to load available assets'
            }));
        } finally {
            if (requestId === availableAssetsRequestIdRef.current) {
                setIsLoadingAssets(false);
            }
        }
    }, [clientId, currentPage, pageSize, searchTerm, associatedAssetIds, t]);

    // A different client has a different asset list: drop the picker's page, filter and
    // selection so a stale page number or search can't hide the new client's assets.
    // Already-linked assets are left alone — they belong to the entity, not the client.
    const previousClientIdRef = useRef(clientId);
    useEffect(() => {
        if (previousClientIdRef.current === clientId) return;
        previousClientIdRef.current = clientId;
        // Invalidate any in-flight request for the previous client.
        availableAssetsRequestIdRef.current++;
        setCurrentPage(1);
        setSearchTerm('');
        setSelectedAssets(new Map());
        setAvailableAssets([]);
        setTotalAssets(0);
    }, [clientId]);

    // Load available assets when dialog opens or search/pagination changes
    useEffect(() => {
        if (isAddDialogOpen) {
            void loadAvailableAssets();
        }
    }, [isAddDialogOpen, loadAvailableAssets]);

    // Drawer data loading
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
            setDrawerError(t('associatedAssets.errors.loadDrawerFailed', {
                defaultValue: 'Unable to load asset details right now. Please try again.'
            }));
        } finally {
            if (lastRequestIdRef.current === requestId) {
                setDrawerLoading(false);
            }
        }
    }, [t]);

    // Cleanup drawer fetch on unmount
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

    const handleAddAssets = async () => {
        if (selectedAssets.size === 0) {
            toast.error(t('associatedAssets.errors.selectAtLeastOneAsset', {
                defaultValue: 'Please select at least one asset'
            }));
            return;
        }

        try {
            // Someone who may not edit assets (a seat technician, whose asset surface is read-only) links a device to
            // a ticket through the ticket: `linkAssetToTicket` authorizes it from the asset read and the ticket update.
            // Asked only when linking, so opening the ticket costs nothing extra.
            const linkThroughTicket = entityType === 'ticket'
                && (await getAssetSurfaceAccess()).closedActions.includes('update');
            // Create associations for all selected assets, tracking successes and failures
            const results = await Promise.allSettled(
                Array.from(selectedAssets.values()).map(({ asset, relationshipType }) =>
                    (linkThroughTicket
                        ? linkAssetToTicket({ asset_id: asset.asset_id, ticket_id: entityId, relationship_type: relationshipType })
                        : createAssetAssociation({
                            asset_id: asset.asset_id,
                            entity_id: entityId,
                            entity_type: entityType,
                            relationship_type: relationshipType
                        })
                    ).then(unwrapAssetActionResult)
                )
            );

            const succeeded = results.filter(r => r.status === 'fulfilled').length;
            const failed = results.filter(r => r.status === 'rejected').length;

            if (succeeded > 0 && failed === 0) {
                toast.success(t('associatedAssets.success.associated', {
                    defaultValue: '{{count}} assets associated successfully',
                    count: succeeded
                }));
            } else if (succeeded > 0 && failed > 0) {
                toast.success(t('associatedAssets.success.associatedPartial', {
                    defaultValue: '{{count}} assets associated successfully, {{failed}} failed (may already be associated)',
                    count: succeeded,
                    failed
                }));
            } else {
                toast.error(t('associatedAssets.errors.associateFailed', {
                    defaultValue: 'Failed to associate assets - they may already be associated'
                }));
            }

            handleCloseDialog();
            loadAssociatedAssets();
        } catch (error) {
            handleError(error, t('associatedAssets.errors.associationFailed', {
                defaultValue: 'Failed to associate assets'
            }));
        }
    };

    const handleRemoveAsset = async (assetId: string) => {
        try {
            const result = await removeAssetAssociation(assetId, entityId, entityType);
            // Pass the returned error itself: rethrown, handleError would show only the fallback.
            if (isAssetActionError(result)) {
                handleError(result);
                return;
            }
            toast.success(t('associatedAssets.success.removed', {
                defaultValue: 'Asset association removed'
            }));
            loadAssociatedAssets();
        } catch (error) {
            handleError(error, t('associatedAssets.errors.removeFailed', {
                defaultValue: 'Failed to remove asset association'
            }));
        }
    };

    const handleCloseDialog = () => {
        setIsAddDialogOpen(false);
        setSelectedAssets(new Map());
        setSearchTerm('');
        setCurrentPage(1);
        setDefaultRelationshipType('affected');
    };

    const handleOpenDialog = () => {
        setIsAddDialogOpen(true);
        setCurrentPage(1);
        setSearchTerm('');
        setSelectedAssets(new Map());
    };

    const handleSearchChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        setSearchTerm(e.target.value);
        setCurrentPage(1);
    };

    const handlePageChange = (page: number) => {
        setCurrentPage(page);
    };

    const handleAssetToggle = (asset: Asset) => {
        setSelectedAssets(prev => {
            const newMap = new Map(prev);
            if (newMap.has(asset.asset_id)) {
                newMap.delete(asset.asset_id);
            } else {
                newMap.set(asset.asset_id, { asset, relationshipType: defaultRelationshipType });
            }
            return newMap;
        });
    };

    const handleSelectAll = () => {
        if (areAllCurrentPageSelected()) {
            // Deselect all on current page
            setSelectedAssets(prev => {
                const newMap = new Map(prev);
                availableAssets.forEach(asset => newMap.delete(asset.asset_id));
                return newMap;
            });
        } else {
            // Select all on current page
            setSelectedAssets(prev => {
                const newMap = new Map(prev);
                availableAssets.forEach(asset => {
                    if (!newMap.has(asset.asset_id)) {
                        newMap.set(asset.asset_id, { asset, relationshipType: defaultRelationshipType });
                    }
                });
                return newMap;
            });
        }
    };

    const handleRelationshipTypeChange = (assetId: string, type: 'affected' | 'related') => {
        setSelectedAssets(prev => {
            const newMap = new Map(prev);
            const existing = newMap.get(assetId);
            if (existing) {
                newMap.set(assetId, { ...existing, relationshipType: type });
            }
            return newMap;
        });
    };

    const areAllCurrentPageSelected = () => {
        return availableAssets.length > 0 && availableAssets.every(asset => selectedAssets.has(asset.asset_id));
    };

    const areSomeCurrentPageSelected = () => {
        return availableAssets.some(asset => selectedAssets.has(asset.asset_id)) && !areAllCurrentPageSelected();
    };

    const relationshipOptions: SelectOption[] = [
        { label: getRelationshipTypeLabel('affected'), value: 'affected' },
        { label: getRelationshipTypeLabel('related'), value: 'related' }
    ];

    const getSelectedAssetNames = () => {
        return Array.from(selectedAssets.values()).map(({ asset }) => asset.name).join(', ');
    };

    const totalPages = Math.ceil(totalAssets / pageSize);

    // Condensed list - show first 2 by default, expandable
    const INITIAL_DISPLAY_COUNT = 2;
    const [isExpanded, setIsExpanded] = useState(false);
    const visibleAssets = isExpanded ? associatedAssets : associatedAssets.slice(0, INITIAL_DISPLAY_COUNT);
    // C4: "In office - Main Office / Shelf B3" / "With vendor" chip for equipment the MSP holds.
    const custodyBadges = useCustodyBadges(visibleAssets.map((association) => association.asset_id));
    const rmaBadges = useRmaBadges(visibleAssets.map((association) => association.asset_id));
    const hiddenCount = associatedAssets.length - INITIAL_DISPLAY_COUNT;

    const getAssetTypeIcon = (type: string) => {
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
                // Custom type: use its registry-configured icon, else generic.
                const customIcon = assetTypeEntries
                    ?.find((entry) => entry.slug === type && !entry.is_builtin)?.icon;
                if (customIcon) {
                    const CustomIcon = getIconComponent(customIcon);
                    return <CustomIcon {...iconProps} />;
                }
                return <Boxes {...iconProps} />;
            }
        }
    };

    return (
        <ReflectionContainer id={id} label={t('associatedAssets.title', { defaultValue: 'Assets' })}>
            <ContentCard
                id={id}
                collapsible
                defaultExpanded={associatedAssets.length > 0}
                title={t('associatedAssets.title', { defaultValue: 'Assets' })}
                headerIcon={<Monitor className="w-5 h-5" />}
                count={associatedAssets.length}
                addButton={readOnly ? undefined : {
                    id: 'add-asset-button',
                    label: t('associatedAssets.actions.addAsset', { defaultValue: 'Add asset' }),
                    onClick: handleOpenDialog
                }}
            >
                {isLoading ? (
                    <div className="text-gray-500 text-center py-empty">
                        {t('associatedAssets.loading.assets', { defaultValue: 'Loading assets...' })}
                    </div>
                ) : associatedAssets.length === 0 ? (
                    <div className="text-gray-500 text-center py-empty">
                        {t('associatedAssets.empty.noneAssociated', {
                            defaultValue: 'No assets associated with this ticket.'
                        })}
                    </div>
                ) : (
                    <div className="space-y-2">
                        {visibleAssets.map((association): React.JSX.Element => (
                            <div
                                key={`${association.asset_id}-${association.entity_id}`}
                                className="p-tile bg-white border border-gray-200 rounded-lg hover:bg-gray-50 transition-colors"
                            >
                                {/* Row 1: Name + RMM indicator + Remove (fixed-size icon buttons only on the right) */}
                                <div className="flex items-center justify-between gap-toolbar" data-testid={`associated-asset-name-row-${association.asset_id}`}>
                                    <div className="flex min-w-0 flex-1 items-center gap-toolbar">
                                {association.asset ? (
                                    (() => {
                                        const asset = association.asset;
                                        return (
                                        <Button
                                            id={`asset-name-${association.asset_id}`}
                                            variant="link"
                                            size="sm"
                                            onClick={() => openDrawerForAsset(asset)}
                                            title={asset.name}
                                            className="h-auto min-w-0 flex-1 max-w-full p-0 text-sm font-medium truncate text-left justify-start"
                                        >
                                            {asset.name}
                                        </Button>
                                        );
                                    })()
                                ) : (
                                    <span className="min-w-0 flex-1 text-sm font-medium text-gray-900 truncate">
                                        {t('associatedAssets.empty.unknownAsset', {
                                            defaultValue: 'Unknown asset'
                                                })}
                                            </span>
                                        )}
                                        {association.asset && (
                                            <RmmStatusIndicator asset={association.asset} size="sm" />
                                        )}
                                    </div>
                                    <div className="flex flex-shrink-0 items-center">
                                        {!readOnly && <Button
                                            id={`remove-asset-${association.asset_id}`}
                                            variant="outline"
                                            size="sm"
                                            aria-label={t('common.actions.remove', { defaultValue: 'Remove' })}
                                            title={t('common.actions.remove', { defaultValue: 'Remove' })}
                                            onClick={() => handleRemoveAsset(association.asset_id)}
                                            className="text-gray-600 hover:text-gray-900"
                                        >
                                            <span aria-hidden="true">×</span>
                                        </Button>}
                                    </div>
                                </div>
                                {/* Meta row: status badge, custody chip and remote-access icon wrap together beneath the name so the
                                    name keeps the full row-1 width. The panel is ~230px wide at every desktop viewport, so viewport
                                    breakpoints cannot decide what fits; wrapping does. Collapses when it has no content. */}
                                <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-1.5 empty:hidden" data-testid={`associated-asset-custody-row-${association.asset_id}`}>
                                    {association.asset && (
                                        <Badge variant={
                                            association.asset.status === 'active' ? 'success' :
                                            association.asset.status === 'maintenance' ? 'warning' :
                                            'default-muted'
                                        }>
                                            {getAssetStatusLabel(association.asset.status)}
                                        </Badge>
                                    )}
                                    <CustodyBadge id={`associated-asset-custody-${association.asset_id}`} badge={custodyBadges.get(association.asset_id)} />
                                    <RmaBadge id={`associated-asset-rma-${association.asset_id}`} badge={rmaBadges.get(association.asset_id)} />
                                    {association.asset && (
                                        <RemoteAccessButton
                                            asset={association.asset}
                                            variant="ghost"
                                            size="sm"
                                            hasTemplateLinks={hasTemplateLinks}
                                            surface="ticket-sidebar"
                                            iconOnly
                                        />
                                    )}
                                </div>
                                {/* Row 2: Icon + Tag + Type + Relationship */}
                                <div className="flex min-w-0 items-center gap-toolbar mt-help text-xs text-gray-500">
                                    {association.asset && (
                                        <span className="flex-shrink-0">{getAssetTypeIcon(association.asset.asset_type)}</span>
                                    )}
                                    <span className={`min-w-0 truncate ${association.asset?.asset_tag ? 'font-identifier' : ''}`} title={association.asset?.asset_tag || undefined}>
                                        {association.asset?.asset_tag || t('common.states.na', { defaultValue: 'N/A' })}
                                    </span>
                                    <span className="flex-shrink-0">•</span>
                                    <span className="min-w-0 truncate" title={association.asset ? getAssetTypeLabel(association.asset.asset_type) : undefined}>
                                        {association.asset ? getAssetTypeLabel(association.asset.asset_type) : ''}
                                    </span>
                                    <span className="flex-shrink-0">•</span>
                                    <span className="min-w-0 truncate" title={getRelationshipTypeLabel(association.relationship_type)}>
                                        {getRelationshipTypeLabel(association.relationship_type)}
                                    </span>
                                </div>
                            </div>
                        ))}

                        {/* Expandable section for additional assets */}
                        {hiddenCount > 0 && (
                            <Button
                                id="expand-assets-button"
                                variant="outline"
                                onClick={() => setIsExpanded(!isExpanded)}
                                className="flex items-center gap-1 px-tile-x py-list-row w-full text-left text-primary-600 hover:text-primary-700 justify-start"
                            >
                                <span className="text-lg">+</span>
                                <span className="underline">
                                    {isExpanded
                                        ? t('associatedAssets.actions.showLess', { defaultValue: 'Show less' })
                                        : t('associatedAssets.actions.moreAssets', {
                                            defaultValue: '{{count}} more assets',
                                            count: hiddenCount
                                        })}
                                </span>
                                <svg
                                    className={`w-4 h-4 ml-1 transition-transform ${isExpanded ? 'rotate-180' : ''}`}
                                    fill="none"
                                    stroke="currentColor"
                                    viewBox="0 0 24 24"
                                >
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                                </svg>
                            </Button>
                        )}
                    </div>
                )}

                <Dialog
                    id={`${id}-dialog`}
                    isOpen={isAddDialogOpen}
                    onClose={handleCloseDialog}
                    title={t('associatedAssets.dialog.title', { defaultValue: 'Add asset' })}
                    footer={(
                        <div className="flex justify-end space-x-toolbar">
                            <Button
                                id='cancel-button'
                                variant="outline"
                                onClick={handleCloseDialog}
                            >
                                {t('common.actions.cancel', { defaultValue: 'Cancel' })}
                            </Button>
                            <Button
                                id='confirm-add-asset-button'
                                onClick={handleAddAssets}
                                disabled={selectedAssets.size === 0}
                            >
                                {t('associatedAssets.dialog.actions.addAssets', {
                                    defaultValue: 'Add assets',
                                    count: selectedAssets.size
                                })}
                            </Button>
                        </div>
                    )}
                >
                    <div className="space-y-field" style={{ minWidth: '700px' }}>
                        {/* Search input */}
                        <div>
                            <label className="block text-sm font-medium text-gray-700 mb-label">
                                {t('associatedAssets.dialog.search.label', { defaultValue: 'Search assets' })}
                            </label>
                            <SearchInput
                                id={`${id}-search`}
                                value={searchTerm}
                                onChange={handleSearchChange}
                                placeholder={t('associatedAssets.dialog.search.placeholder', {
                                    defaultValue: 'Search by name, tag, or serial...'
                                })}
                                className="w-full"
                            />
                        </div>

                        {/* Asset selection table */}
                        <div className="border rounded-lg overflow-hidden">
                            {isLoadingAssets ? (
                                <div className="p-empty text-center text-gray-500">
                                    {t('associatedAssets.dialog.loadingAssets', { defaultValue: 'Loading assets...' })}
                                </div>
                            ) : availableAssets.length === 0 ? (
                                <div className="p-empty text-center text-gray-500">
                                    {searchTerm
                                        ? t('associatedAssets.dialog.empty.search', {
                                            defaultValue: 'No assets found matching your search'
                                        })
                                        : t('associatedAssets.dialog.empty.available', {
                                            defaultValue: 'No assets available for this client'
                                        })}
                                </div>
                            ) : (
                                <table className="min-w-full divide-y divide-gray-200">
                                    <thead className="bg-gray-50">
                                        <tr>
                                            <th className="px-tile-x py-list-row text-left w-10">
                                                <Checkbox
                                                    id="select-all-assets"
                                                    checked={areAllCurrentPageSelected()}
                                                    indeterminate={areSomeCurrentPageSelected()}
                                                    onChange={handleSelectAll}
                                                />
                                            </th>
                                            <th className="px-tile-x py-list-row text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                                                {t('associatedAssets.table.name', { defaultValue: 'Name' })}
                                            </th>
                                            <th className="px-tile-x py-list-row text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                                                {t('associatedAssets.table.assetTag', { defaultValue: 'Asset tag' })}
                                            </th>
                                            <th className="px-tile-x py-list-row text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                                                {t('associatedAssets.table.type', { defaultValue: 'Type' })}
                                            </th>
                                            <th className="px-tile-x py-list-row text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                                                {t('associatedAssets.table.status', { defaultValue: 'Status' })}
                                            </th>
                                        </tr>
                                    </thead>
                                    <tbody className="bg-white divide-y divide-gray-200">
                                        {availableAssets.map((asset) => {
                                            const isSelected = selectedAssets.has(asset.asset_id);
                                            const selectedData = selectedAssets.get(asset.asset_id);
                                            return (
                                                <tr
                                                    key={asset.asset_id}
                                                    className={`hover:bg-gray-50 cursor-pointer ${isSelected ? 'bg-primary-50' : ''}`}
                                                    onClick={() => handleAssetToggle(asset)}
                                                >
                                                    <td className="px-tile-x py-list-row" onClick={(e) => e.stopPropagation()}>
                                                        <Checkbox
                                                            id={`select-asset-${asset.asset_id}`}
                                                            checked={isSelected}
                                                            onChange={() => handleAssetToggle(asset)}
                                                        />
                                                    </td>
                                                    <td className="px-tile-x py-list-row">
                                                        <div className="flex items-center gap-toolbar">
                                                            <span className="font-medium text-gray-900">{asset.name}</span>
                                                            <RmmStatusIndicator asset={asset} size="sm" />
                                                        </div>
                                                    </td>
                                                    <td className="px-tile-x py-list-row text-gray-600">
                                                        {asset.asset_tag}
                                                    </td>
                                                    <td className="px-tile-x py-list-row text-gray-600">
                                                        {getAssetTypeLabel(asset.asset_type)}
                                                    </td>
                                                    <td className="px-tile-x py-list-row" onClick={(e) => e.stopPropagation()}>
                                                        {isSelected ? (
                                                            <CustomSelect
                                                                options={relationshipOptions}
                                                                value={selectedData?.relationshipType || 'affected'}
                                                                onValueChange={(value) => handleRelationshipTypeChange(asset.asset_id, value as 'affected' | 'related')}
                                                                placeholder={t('associatedAssets.dialog.relationship.placeholder', {
                                                                    defaultValue: 'Type...'
                                                                })}
                                                            />
                                                        ) : (
                                                            <Badge variant={
                                                                asset.status === 'active' ? 'success' :
                                                                asset.status === 'maintenance' ? 'warning' :
                                                                'default-muted'
                                                            }>
                                                                {getAssetStatusLabel(asset.status)}
                                                            </Badge>
                                                        )}
                                                    </td>
                                                </tr>
                                            );
                                        })}
                                    </tbody>
                                </table>
                            )}
                        </div>

                        {/* Pagination */}
                        {totalPages > 1 && (
                            <Pagination
                                id={`${id}-pagination`}
                                currentPage={currentPage}
                                totalItems={totalAssets}
                                itemsPerPage={pageSize}
                                onPageChange={handlePageChange}
                                variant="compact"
                            />
                        )}

                        {/* Selected assets indicator */}
                        {selectedAssets.size > 0 && (
                            <div className="p-tile bg-primary-50 rounded-lg text-sm text-primary-700">
                                <span className="font-medium">
                                    {t('associatedAssets.dialog.selectedAssetsLabel', { defaultValue: 'Selected:' })}
                                </span>{' '}
                                {getSelectedAssetNames()}
                            </div>
                        )}

                    </div>
                </Dialog>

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
                    defaultBoardId={defaultBoardId}
                />
            </ContentCard>
        </ReflectionContainer>
    );
}
