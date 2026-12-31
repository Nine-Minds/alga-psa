'use client';

import React, { useCallback, useMemo, useState } from 'react';
import useSWR, { useSWRConfig } from 'swr';
import { toast } from 'react-hot-toast';
import { Pencil, Trash2 } from 'lucide-react';
import type { ColumnDefinition, SoftwareLicenseView } from '@alga-psa/types';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import {
  ListCard,
  ListCardBody,
  ListPage,
  ListPageHeading,
  ListToolbarSurface,
} from '@alga-psa/ui/components/ListToolbar';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { clientFilter } from '@alga-psa/ui/components/ListFilters';
import { useListController } from '@alga-psa/ui/hooks/useListController';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { unwrapAssetActionResult } from '../../actions/assetActionErrors';
import { deleteLicense, listLicenses } from '../../actions/licenseActions';
import { LicenseExpiry, LicenseSeatUsage } from './LicenseDisplay';
import { LicenseFormDialog } from './LicenseFormDialog';
import {
  LICENSES_LIST_CACHE_KEY,
  licenseDetailHref,
  revalidateLicenseCaches,
} from './licenseUiUtils';
import { useLicensePermissions } from './useLicensePermissions';

const DEFAULT_PAGE_SIZE = 25;

/** Assets → Licenses: list of software licenses with seat usage and expiry. */
export function LicensesList() {
  const { t } = useTranslation('msp/assets');
  const { mutate } = useSWRConfig();
  const { canCreate, canUpdate, canDelete } = useLicensePermissions();

  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<SoftwareLicenseView | null>(null);
  const [deleting, setDeleting] = useState<SoftwareLicenseView | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  const list = useListController({
    id: 'licenses',
    search: { placeholder: t('licenses.search', { defaultValue: 'Search licenses' }) },
    filters: [clientFilter({ key: 'clientId', name: t('licenses.filters.client', { defaultValue: 'Client' }) })],
    pageSize: DEFAULT_PAGE_SIZE,
  });
  const { page, pageSize, values: { clientId } } = list.query;
  const search = list.query.search.trim();

  const { data, error, isLoading } = useSWR(
    [LICENSES_LIST_CACHE_KEY, page, pageSize, search, clientId],
    async () =>
      unwrapAssetActionResult(
        await listLicenses({
          page,
          limit: pageSize,
          search: search || undefined,
          client_id: clientId || undefined,
        }),
      ),
  );

  const openCreate = () => {
    setEditing(null);
    setFormOpen(true);
  };
  const openEdit = useCallback((license: SoftwareLicenseView) => {
    setEditing(license);
    setFormOpen(true);
  }, []);

  const confirmDelete = async () => {
    if (!deleting) return;
    setIsDeleting(true);
    try {
      unwrapAssetActionResult(await deleteLicense(deleting.license_id));
      toast.success(t('licenses.toast.deleted', { defaultValue: 'License deleted' }));
      setDeleting(null);
      revalidateLicenseCaches(mutate);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('licenses.errors.deleteFailed', { defaultValue: 'Failed to delete license.' }));
    } finally {
      setIsDeleting(false);
    }
  };

  const columns = useMemo<ColumnDefinition<SoftwareLicenseView>[]>(() => {
    const cols: ColumnDefinition<SoftwareLicenseView>[] = [
      {
        title: t('licenses.columns.name', { defaultValue: 'License' }),
        dataIndex: 'name',
        kind: 'name',
        render: (_v: unknown, row: SoftwareLicenseView) => {
          const subtitle = row.software_name || row.manufacturer;
          return (
            <div className="min-w-0">
              <div className="truncate font-medium text-[rgb(var(--color-text-900))]">{row.name}</div>
              {subtitle ? (
                <div className="truncate text-xs text-[rgb(var(--color-text-500))]">{subtitle}</div>
              ) : null}
            </div>
          );
        },
      },
      {
        title: t('licenses.columns.client', { defaultValue: 'Client' }),
        dataIndex: 'client_name',
        kind: 'text',
        keep: 2,
        render: (_v: unknown, row: SoftwareLicenseView) =>
          row.client_name || t('licenses.mspInternal', { defaultValue: 'MSP-internal' }),
      },
      {
        title: t('licenses.columns.seats', { defaultValue: 'Seats' }),
        dataIndex: 'seats_used',
        kind: 'status',
        keep: 1,
        render: (_v: unknown, row: SoftwareLicenseView) => (
          <LicenseSeatUsage id={`license-seats-${row.license_id}`} used={row.seats_used} total={row.seats} />
        ),
      },
      {
        title: t('licenses.columns.expires', { defaultValue: 'Expires' }),
        dataIndex: 'expiration_date',
        kind: 'date',
        keep: 3,
        render: (_v: unknown, row: SoftwareLicenseView) => (
          <LicenseExpiry id={`license-expiry-${row.license_id}`} expirationDate={row.expiration_date} />
        ),
      },
    ];

    if (canUpdate || canDelete) {
      cols.push({
        title: t('licenses.columns.actions', { defaultValue: 'Actions' }),
        dataIndex: 'license_id',
        kind: 'actions',
        keep: 'always',
        headerClassName: 'text-right',
        render: (_v: unknown, row: SoftwareLicenseView) => (
          <div className="flex justify-end gap-toolbar" onClick={(event) => event.stopPropagation()}>
            {canUpdate ? (
              <Button
                id={`license-edit-${row.license_id}`}
                variant="ghost"
                size="icon"
                aria-label={t('licenses.actions.edit', { defaultValue: 'Edit' })}
                onClick={() => openEdit(row)}
              >
                <Pencil className="h-4 w-4" />
              </Button>
            ) : null}
            {canDelete ? (
              <Button
                id={`license-delete-${row.license_id}`}
                variant="ghost"
                size="icon"
                aria-label={t('licenses.actions.delete', { defaultValue: 'Delete' })}
                onClick={() => setDeleting(row)}
              >
                <Trash2 className="h-4 w-4" />
              </Button>
            ) : null}
          </div>
        ),
      });
    }
    return cols;
  }, [t, canUpdate, canDelete, openEdit]);

  return (
    <ListPage id="licenses-page">
      <ListPageHeading
        title={t('licenses.title', { defaultValue: 'Licenses' })}
        actions={canCreate ? (
          <CreateButton id="licenses-create-button" onClick={openCreate} label={t('licenses.actions.create', { defaultValue: 'New license' })} />
        ) : null}
      />

      <ListCard>
        <ListToolbarSurface>
          <ListFilterToolbar controller={list} />
        </ListToolbarSurface>
        <ListCardBody>
          {error ? (
            <p id="licenses-error" role="alert" className="text-sm text-[rgb(var(--badge-error-text))]">
              {error instanceof Error ? error.message : t('licenses.errors.loadFailed', { defaultValue: 'Unable to load licenses.' })}
            </p>
          ) : null}

          <DataTable
            id="licenses-table"
            data={data?.licenses ?? []}
            columns={columns}
            pagination
            {...list.paging}
            totalItems={data?.total ?? 0}
            onRowClick={(row: SoftwareLicenseView) => list.openRecord(licenseDetailHref(row.license_id))}
            manualSorting={false}
          />
          {!isLoading && !error && (data?.licenses?.length ?? 0) === 0 ? (
            <p id="licenses-empty" className="text-sm text-[rgb(var(--color-text-500))]">
              {t('licenses.empty', { defaultValue: 'No licenses found.' })}
            </p>
          ) : null}
        </ListCardBody>
      </ListCard>

      <LicenseFormDialog
        isOpen={formOpen}
        onClose={() => setFormOpen(false)}
        license={editing}
        canReveal={canUpdate}
        onSaved={() => revalidateLicenseCaches(mutate)}
      />

      <ConfirmationDialog
        id="license-delete-dialog"
        isOpen={deleting !== null}
        onClose={() => setDeleting(null)}
        onConfirm={confirmDelete}
        isConfirming={isDeleting}
        title={t('licenses.delete.title', { defaultValue: 'Delete license' })}
        message={t('licenses.delete.message', {
          defaultValue: 'Delete "{{name}}"? This cannot be undone. Licenses with seats checked out cannot be deleted.',
          name: deleting?.name ?? '',
        })}
        confirmLabel={t('licenses.actions.delete', { defaultValue: 'Delete' })}
        cancelLabel={t('licenses.actions.cancel', { defaultValue: 'Cancel' })}
      />
    </ListPage>
  );
}
