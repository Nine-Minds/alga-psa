'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import useSWR, { useSWRConfig } from 'swr';
import { toast } from 'react-hot-toast';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import type { ColumnDefinition, SoftwareLicenseView } from '@alga-psa/types';
import { Button } from '@alga-psa/ui/components/Button';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Input } from '@alga-psa/ui/components/Input';
import {
  ListCard,
  ListCardBody,
  ListPage,
  ListPageHeading,
  ListToolbarRow,
  ListToolbarSurface,
} from '@alga-psa/ui/components/ListToolbar';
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
  const router = useRouter();
  const { mutate } = useSWRConfig();
  const { canCreate, canUpdate, canDelete } = useLicensePermissions();

  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [clientId, setClientId] = useState<string | null>(null);
  const [clientFilterState, setClientFilterState] = useState<'all' | 'active' | 'inactive'>('active');
  const [clientTypeFilter, setClientTypeFilter] = useState<'all' | 'company' | 'individual'>('all');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE);
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<SoftwareLicenseView | null>(null);
  const [deleting, setDeleting] = useState<SoftwareLicenseView | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => {
      setSearch(searchInput.trim());
      setPage(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [searchInput]);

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
        keep: 2,
        render: (_v: unknown, row: SoftwareLicenseView) =>
          row.client_name || t('licenses.mspInternal', { defaultValue: 'MSP-internal' }),
      },
      {
        title: t('licenses.columns.seats', { defaultValue: 'Seats' }),
        dataIndex: 'seats_used',
        keep: 1,
        render: (_v: unknown, row: SoftwareLicenseView) => (
          <LicenseSeatUsage id={`license-seats-${row.license_id}`} used={row.seats_used} total={row.seats} />
        ),
      },
      {
        title: t('licenses.columns.expires', { defaultValue: 'Expires' }),
        dataIndex: 'expiration_date',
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
        keep: 'always',
        headerClassName: 'text-right',
        render: (_v: unknown, row: SoftwareLicenseView) => (
          <div className="flex justify-end gap-1" onClick={(event) => event.stopPropagation()}>
            {canUpdate ? (
              <Button
                id={`license-edit-${row.license_id}`}
                variant="ghost"
                size="sm"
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
                size="sm"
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
          <Button id="licenses-create-button" onClick={openCreate}>
            <Plus className="mr-2 h-4 w-4" />
            {t('licenses.actions.create', { defaultValue: 'Create license' })}
          </Button>
        ) : null}
      />

      <ListCard>
        <ListToolbarSurface>
          <ListToolbarRow>
            <div className="w-full max-w-xs">
              <Input
                id="licenses-search"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder={t('licenses.search', { defaultValue: 'Search licenses' })}
                aria-label={t('licenses.search', { defaultValue: 'Search licenses' })}
              />
            </div>
            <ClientPicker
              id="licenses-client-filter"
              selectedClientId={clientId}
              onSelect={(id) => {
                setClientId(id);
                setPage(1);
              }}
              filterState={clientFilterState}
              onFilterStateChange={setClientFilterState}
              clientTypeFilter={clientTypeFilter}
              onClientTypeFilterChange={setClientTypeFilter}
              placeholder={t('licenses.filters.client', { defaultValue: 'Client' })}
              fitContent
              triggerVariant="ghost"
              triggerSize="sm"
            />
          </ListToolbarRow>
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
            currentPage={page}
            pageSize={pageSize}
            totalItems={data?.total ?? 0}
            onPageChange={setPage}
            onItemsPerPageChange={(size) => {
              setPageSize(size);
              setPage(1);
            }}
            onRowClick={(row: SoftwareLicenseView) => router.push(licenseDetailHref(row.license_id))}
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
