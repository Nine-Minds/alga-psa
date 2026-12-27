'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import useSWR, { useSWRConfig } from 'swr';
import { toast } from 'react-hot-toast';
import { Plus } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import { Card, CardContent, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { SearchInput } from '@alga-psa/ui/components/SearchInput';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { useTileData } from '@alga-psa/ui/components/bento';
import type {
  Asset,
  AssetSoftwareDisplayItem,
  AssetSoftwareListResponse,
  ColumnDefinition,
  SoftwareCategory,
} from '@alga-psa/types';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useFormatYmd } from '@alga-psa/ui/lib/i18n/useFormatYmd';
import { handleError } from '@alga-psa/ui/lib/errorHandling';
import { unwrapAssetActionResult } from '../../actions/assetActionErrors';
import {
  canWriteAssetSoftware,
  getAssetSoftware,
  markAssetSoftwareUninstalled,
  updateSoftwareCatalogEntry,
  upsertAssetSoftwareEntry,
} from '../../actions/softwareActions';
import { useAssetSurfaceControls } from '../../context/AssetSurfaceAccessContext';
import {
  EditAssetSoftwareDialog,
  softwareInstallDateValue,
  type AssetSoftwareDialogValues,
} from './EditAssetSoftwareDialog';

interface SoftwareInventoryTabProps {
  asset: Asset;
}

export const SOFTWARE_TAB_PAGE_SIZE = 50;
const SEARCH_DEBOUNCE_MS = 300;
const ALL_CATEGORIES = 'All';

type Row = AssetSoftwareDisplayItem & { id: string };

/**
 * May this user write this asset's software list? Two independent authorities
 * have to agree, so both are asked:
 *
 *  - the seat authority, which closes whole actions for a seat class whatever
 *    its role grants (read-only client technicians), and
 *  - the asset:update permission on this record, which the server's write
 *    boundary decides. The default Dispatcher, Finance and Project Manager
 *    roles hold asset:read without asset:update, so without this probe they
 *    were offered Add/Edit/Remove controls whose every save was refused.
 *
 * Unknown counts as "no": the controls never appear and then vanish.
 */
function useAssetSoftwareWriteAccess(assetId: string, seatAllowsUpdate: boolean): boolean {
  const { data } = useSWR(
    seatAllowsUpdate && assetId ? ['asset', assetId, 'software-write-access'] : null,
    async () => {
      const outcome = await canWriteAssetSoftware(assetId);
      return (outcome as { can_update?: boolean } | null)?.can_update === true;
    },
  );
  return seatAllowsUpdate && data === true;
}

/**
 * Software installed on one asset, read from the normalized asset_software
 * table — the same source as the client-level Software view, so a drill from
 * there (?software=<title>) lands on the rows it listed, whichever RMM wrote them.
 *
 * Titles can also be added, edited and removed by hand here (asset:update). On
 * an RMM-managed device the provider replaces this list on its own schedule, so
 * every write dialog says a manual change may not survive the next sync.
 */
export const SoftwareInventoryTab: React.FC<SoftwareInventoryTabProps> = ({ asset }) => {
  const { t } = useTranslation('msp/assets');
  const formatYmd = useFormatYmd();
  const { mutate } = useSWRConfig();
  const { canUpdate: seatAllowsUpdate } = useAssetSurfaceControls();
  const canUpdate = useAssetSoftwareWriteAccess(asset.asset_id, seatAllowsUpdate);
  const searchParams = useSearchParams();
  const [searchInput, setSearchInput] = useState(() => searchParams?.get('software') ?? '');
  const [search, setSearch] = useState(() => (searchParams?.get('software') ?? '').trim());
  const [category, setCategory] = useState<string>(ALL_CATEGORIES);
  const [page, setPage] = useState(1);
  const [refreshKey, setRefreshKey] = useState(0);
  const [dialogMode, setDialogMode] = useState<'add' | 'edit' | null>(null);
  const [editing, setEditing] = useState<AssetSoftwareDisplayItem | null>(null);
  const [removing, setRemoving] = useState<AssetSoftwareDisplayItem | null>(null);
  const [isRemoving, setIsRemoving] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => {
      setSearch(searchInput.trim());
      setPage(1);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const { data, error, loading } = useTileData<AssetSoftwareListResponse>(
    () => getAssetSoftware({
      asset_id: asset.asset_id,
      search: search || undefined,
      category: category === ALL_CATEGORIES ? undefined : (category as SoftwareCategory),
      page,
      limit: SOFTWARE_TAB_PAGE_SIZE,
    }),
    [asset.asset_id, search, category, page, refreshKey],
    () => t('softwareInventoryTab.loadError', { defaultValue: 'Could not load software inventory.' }),
  );

  const total = data?.total ?? 0;
  const unknownValue = t('softwareInventoryTab.values.unknown', { defaultValue: 'Unknown' });
  const rows = useMemo<Row[]>(
    () => (data?.software ?? []).map((item) => ({ ...item, id: item.install_id })),
    [data],
  );

  /**
   * Reload this list and the bento software count, which reads the same
   * asset_software rows through its own SWR key. A removal that emptied the
   * last page steps back one page so the table is not left on an empty one.
   */
  const afterMutation = useCallback(async (options?: { rowsOnPageBefore?: number }) => {
    if (options?.rowsOnPageBefore === 1 && page > 1) {
      setPage((current) => Math.max(1, current - 1));
    }
    setRefreshKey((current) => current + 1);
    await mutate(['asset', asset.asset_id, 'software-summary']);
  }, [asset.asset_id, mutate, page]);

  const handleSubmit = useCallback(async (values: AssetSoftwareDialogValues) => {
    const target = editing;
    const saved = unwrapAssetActionResult(await upsertAssetSoftwareEntry(
      asset.asset_id,
      target
        // An existing install is edited by its catalog id. Re-deriving the
        // identity from the title on screen would miss rows another writer
        // normalized differently (the NinjaOne sync only lowercases) and
        // install a duplicate beside the one being edited.
        ? { software_id: target.software_id, install_id: target.install_id, version: values.version, install_date: values.install_date }
        : {
          name: values.name,
          publisher: values.publisher,
          // An add has nothing to clear, so an empty field is omitted instead
          // of sent as null: adding a title this device already has keeps what
          // is stored for it rather than wiping the version silently.
          ...(values.version !== null ? { version: values.version } : {}),
          ...(values.install_date !== null ? { install_date: values.install_date } : {}),
        },
    ));
    if (target && values.category !== undefined && values.category !== target.category) {
      unwrapAssetActionResult(await updateSoftwareCatalogEntry(target.software_id, { category: values.category }));
    }
    // An add that landed on a title the device already had edited that install:
    // say so rather than claim an addition that never happened.
    toast.success(target || !saved.installed
      ? t('softwareInventoryTab.success.updated', { defaultValue: 'Software updated' })
      : t('softwareInventoryTab.success.added', { defaultValue: 'Software added' }));
    setDialogMode(null);
    setEditing(null);
    await afterMutation();
  }, [afterMutation, asset.asset_id, editing, t]);

  const handleRemove = useCallback(async () => {
    if (!removing) return;
    setIsRemoving(true);
    try {
      unwrapAssetActionResult(await markAssetSoftwareUninstalled(asset.asset_id, removing.software_id, removing.install_id));
      toast.success(t('softwareInventoryTab.success.removed', { defaultValue: 'Software marked uninstalled' }));
      setRemoving(null);
      await afterMutation({ rowsOnPageBefore: rows.length });
    } catch (cause) {
      handleError(cause, t('softwareInventoryTab.errors.removeFailed', {
        defaultValue: 'Could not mark this software uninstalled.',
      }));
    } finally {
      setIsRemoving(false);
    }
  }, [afterMutation, asset.asset_id, removing, rows.length, t]);

  const columns = useMemo<ColumnDefinition<Row>[]>(() => {
    const base: ColumnDefinition<Row>[] = [
      {
        title: t('softwareInventoryTab.table.name', { defaultValue: 'Name' }),
        dataIndex: 'name',
        sortable: false,
        render: (value: string) => <span className="font-medium text-gray-900">{value}</span>,
      },
      {
        title: t('softwareInventoryTab.table.version', { defaultValue: 'Version' }),
        dataIndex: 'version',
        sortable: false,
        render: (value: string | null, record: Row) => (
          <div className="text-gray-500">
            {value || unknownValue}
            {(record.architecture || record.install_path) && (
              <div className="text-xs break-all">{[record.architecture, record.install_path].filter(Boolean).join(' · ')}</div>
            )}
          </div>
        ),
      },
      {
        title: t('softwareInventoryTab.table.publisher', { defaultValue: 'Publisher' }),
        dataIndex: 'publisher',
        sortable: false,
        render: (value: string | null) => <span className="text-gray-500">{value || unknownValue}</span>,
      },
      {
        title: t('softwareInventoryTab.table.installDate', { defaultValue: 'Install date' }),
        dataIndex: 'install_date',
        sortable: false,
        // A DATE column has no time of day: format the calendar day itself, so
        // it never shifts a day for a viewer west of UTC. The value reaches the
        // client as a plain date or as a Date, depending on the query adapter.
        render: (value: string | Date | null) => {
          const ymd = softwareInstallDateValue(value);
          return <span className="text-gray-500">{ymd ? formatYmd(ymd) : '-'}</span>;
        },
      },
    ];
    if (!canUpdate) return base;
    return [...base, {
      title: t('softwareInventoryTab.table.actions', { defaultValue: 'Actions' }),
      dataIndex: 'install_id',
      sortable: false,
      render: (_value: string, record: Row) => (
        <div className="flex items-center gap-2">
          <Button
            id={`asset-software-edit-${record.install_id}`}
            variant="outline"
            size="xs"
            onClick={() => { setEditing(record); setDialogMode('edit'); }}
          >
            {t('softwareInventoryTab.actions.edit', { defaultValue: 'Edit' })}
          </Button>
          <Button
            id={`asset-software-remove-${record.install_id}`}
            variant="outline"
            size="xs"
            onClick={() => setRemoving(record)}
          >
            {t('softwareInventoryTab.actions.remove', { defaultValue: 'Remove' })}
          </Button>
        </div>
      ),
    }];
  }, [canUpdate, formatYmd, t, unknownValue]);

  const filtered = Boolean(search) || category !== ALL_CATEGORIES;
  const showEmpty = !loading && !error && data !== null && total === 0;

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between space-y-0">
        <CardTitle>{t('softwareInventoryTab.title', { defaultValue: 'Software inventory' })}</CardTitle>
        {canUpdate && (
          <Button
            id="asset-software-add"
            variant="outline"
            size="xs"
            className="flex items-center gap-2"
            onClick={() => { setEditing(null); setDialogMode('add'); }}
          >
            <Plus size={14} />
            {t('softwareInventoryTab.actions.add', { defaultValue: 'Add software' })}
          </Button>
        )}
      </CardHeader>
      <CardContent>
        <div className="flex items-center gap-4 mb-4">
          <div className="relative flex-1">
            <SearchInput
              id="asset-software-search"
              placeholder={t('softwareInventoryTab.searchPlaceholder', {
                defaultValue: 'Search software...'
              })}
              aria-label={t('softwareInventoryTab.searchPlaceholder', { defaultValue: 'Search software...' })}
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              onClear={() => setSearchInput('')}
              className="w-full h-9 text-sm"
            />
          </div>
          <CustomSelect
            id="asset-software-category"
            placeholder={t('softwareInventoryTab.category.placeholder', {
              defaultValue: 'Category'
            })}
            options={[
              { value: ALL_CATEGORIES, label: t('softwareInventoryTab.category.options.all', { defaultValue: 'All' }) },
              { value: 'Browser', label: t('softwareInventoryTab.category.options.browser', { defaultValue: 'Browser' }) },
              { value: 'Security', label: t('softwareInventoryTab.category.options.security', { defaultValue: 'Security' }) },
              { value: 'Productivity', label: t('softwareInventoryTab.category.options.productivity', { defaultValue: 'Productivity' }) },
              { value: 'Development', label: t('softwareInventoryTab.category.options.development', { defaultValue: 'Development' }) }
            ]}
            value={category}
            onValueChange={(value) => { setCategory(value); setPage(1); }}
            className="w-48"
          />
        </div>

        {error && (
          <p id="asset-software-error" className="mb-4 text-sm text-red-600 dark:text-red-400">{error}</p>
        )}

        {showEmpty ? (
          <div id="asset-software-empty" className="h-24 flex items-center justify-center text-center text-gray-400">
            {filtered
              ? t('softwareInventoryTab.empty', { defaultValue: 'No software found matching your search.' })
              : t('softwareInventoryTab.noInventory', { defaultValue: 'No software inventory has been collected for this device yet.' })}
          </div>
        ) : !error && (
          <DataTable
            id="asset-software-table"
            data={rows}
            columns={columns}
            pagination
            persistPageSize={false}
            pageSize={SOFTWARE_TAB_PAGE_SIZE}
            currentPage={page}
            onPageChange={setPage}
            totalItems={total}
          />
        )}

        <div className="mt-4 text-xs text-gray-400 text-right">
          {t('softwareInventoryTab.totalItems', {
            defaultValue: 'Total items: {{count}}',
            count: total
          })}
        </div>
      </CardContent>

      {canUpdate && dialogMode && (
        <EditAssetSoftwareDialog
          isOpen
          mode={dialogMode}
          entry={editing}
          rmmProvider={asset.rmm_provider ?? null}
          onClose={() => { setDialogMode(null); setEditing(null); }}
          onSubmit={handleSubmit}
        />
      )}

      {canUpdate && removing && (
        <ConfirmationDialog
          id="asset-software-remove-dialog"
          isOpen
          onClose={() => setRemoving(null)}
          onConfirm={handleRemove}
          isConfirming={isRemoving}
          title={t('softwareInventoryTab.remove.title', { defaultValue: 'Remove software' })}
          confirmLabel={t('softwareInventoryTab.actions.remove', { defaultValue: 'Remove' })}
          message={[
            t('softwareInventoryTab.remove.message', {
              defaultValue: '{{name}} will be marked uninstalled on this device. Its install history is kept.',
              name: removing.name,
            }),
            asset.rmm_provider
              ? t('softwareInventoryTab.rmmNotice', {
                defaultValue: "This device's software list is synced from its RMM. Manual changes may be replaced at the next sync.",
              })
              : '',
          ].filter(Boolean).join(' ')}
        />
      )}
    </Card>
  );
};
