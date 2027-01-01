import React, { memo } from 'react';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { ColumnDefinition } from '@alga-psa/types';
import type { IClient, IClientWithLocation } from '@alga-psa/types';
import { ITag } from '@alga-psa/types';
import { MoreVertical, Pencil, Trash2, ExternalLink, Shield, ShieldOff } from "lucide-react";
import { ReflectedDropdownMenu } from '@alga-psa/ui/components/ReflectedDropdownMenu';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { Button } from '@alga-psa/ui/components/Button';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import ClientAvatar from '@alga-psa/ui/components/ClientAvatar';
import { TagManager, type SharedTagChoices, type TagManagerPermissions } from '@alga-psa/tags/components';
import { Tooltip } from '@alga-psa/ui/components/Tooltip';
import { useRangeSelection } from '@alga-psa/ui/hooks';
import { useRegisterChild } from '@alga-psa/ui/ui-reflection/useRegisterChild';
import { FormFieldComponent, ButtonComponent } from '@alga-psa/ui/ui-reflection/types';
import { CommonActions } from '@alga-psa/ui/ui-reflection/actionBuilders';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { PhoneText } from '@alga-psa/ui/components/PhoneText';
import type { ListColumnState } from '@alga-psa/list-views';
import { OPTIONAL_CLIENT_COLUMNS } from '../../lib/clientListColumns';


interface ClientsListProps {
    selectedClients: string[];
    filteredClients: IClient[];
    setSelectedClients: (clients: string[]) => void;
    onSelectAll: () => void;
    handleEditClient: (clientId: string) => void;
    handleDeleteClient: (client: IClient) => void;
    onQuickView?: (client: IClient) => void;
    currentPage?: number;
    pageSize?: number;
    totalCount?: number;
    onPageChange?: (page: number) => void;
    onPageSizeChange?: (size: number) => void;
    clientTags?: Record<string, ITag[]>;
    /** True until the tags of the first rows are there, with their buttons. */
    tagsLoading?: boolean;
    tagChoices?: SharedTagChoices;
    tagPermissions?: TagManagerPermissions;
    onTagsChange?: (clientId: string, tags: ITag[]) => void;
    sortBy?: string;
    sortDirection?: 'asc' | 'desc';
    onSortChange?: (sortBy: string, sortDirection: 'asc' | 'desc') => void;
    columnSizing?: Record<string, number>;
    onColumnSizingChange?: (columnSizing: Record<string, number>) => void;
    /** From the list: a link to a client, and opening it, with the way back to this list. */
    recordHref: (href: string) => string;
    openRecord: (href: string) => void;
    tableColumns: ListColumnState;
}

// Component for client selection checkbox
interface ClientCheckboxProps {
  clientId: string;
  checked: boolean;
  onClick: (event: React.MouseEvent<HTMLInputElement>) => void;
}

const ClientCheckbox: React.FC<ClientCheckboxProps> = ({ clientId, checked, onClick }) => {
  const checkboxId = `client-checkbox-${clientId}`;
  const { t } = useTranslation('msp/clients');

  // Register as a child of the table for bulk actions to work properly
  useRegisterChild<FormFieldComponent>({
    id: checkboxId,
    type: 'formField',
    label: t('clientsList.selectClient', { defaultValue: 'Select client' }),
    value: checked ? 'true' : 'false',
    fieldType: 'checkbox'
  });

  return (
    <div>
      <Checkbox
        id={checkboxId}
        checked={checked}
        onClick={onClick}
        onChange={() => { /* controlled via onClick for shift-range support */ }}
        className="cursor-pointer"
        skipRegistration={true}  // We handle registration above with useRegisterChild
      />
    </div>
  );
};

// Component for client name link
interface ClientLinkProps {
  client: IClient;
  href: string;
  onClick: (e: React.MouseEvent) => void;
}

const ClientLink: React.FC<ClientLinkProps> = ({ client, href, onClick }) => {
  const linkId = `client-link-${client.client_id}`;
  const { t } = useTranslation('msp/clients');
  const isDefault = (client as any).is_default;

   useRegisterChild<ButtonComponent>({
     id: linkId,
     type: 'button',
     label: client.client_name,
     actions: [CommonActions.click(t('clientsList.clickThisButton', { defaultValue: 'Click this button' }))]
   });

  return (
    <div className="flex items-center gap-toolbar">
      <a
        data-automation-id={linkId}
        href={href}
        onClick={onClick}
        className="text-[rgb(var(--color-primary-600))] dark:text-[rgb(var(--color-primary-300))] hover:underline font-medium whitespace-normal break-words"
        title={client.client_name}
      >
        {client.client_name}
      </a>
      {isDefault && (
        <div className="inline-flex items-center px-2 py-0.5 rounded-full bg-[rgb(var(--color-primary-500)/0.14)]" title={t('clientsList.defaultClient', { defaultValue: 'Default client' })}>
          <Shield className="h-3 w-3 text-[rgb(var(--color-primary-600))] dark:text-[rgb(var(--color-primary-300))] mr-1" />
          <span className="text-xs text-[rgb(var(--color-primary-700))] dark:text-[rgb(var(--color-primary-300))] font-medium">{t('clientsList.default', { defaultValue: 'Default' })}</span>
        </div>
      )}
      {client.is_tax_exempt && (
        <Tooltip content={t('clientsList.taxExemptTooltip', { defaultValue: 'This client is tax exempt - no taxes will be applied to their invoices' })}>
          <div className="inline-flex items-center px-2 py-0.5 rounded-full bg-[rgb(var(--color-accent-500)/0.16)]">
            <ShieldOff className="h-3 w-3 text-[rgb(var(--color-accent-600))] dark:text-[rgb(var(--color-accent-300))] mr-1" />
            <span className="text-xs text-[rgb(var(--color-accent-700))] dark:text-[rgb(var(--color-accent-300))] font-medium">{t('clientsList.taxExempt', { defaultValue: 'Tax exempt' })}</span>
          </div>
        </Tooltip>
      )}
    </div>
  );
};

const ClientsList = ({
  selectedClients,
  filteredClients,
  setSelectedClients,
  onSelectAll,
  handleEditClient,
  handleDeleteClient,
  onQuickView,
  currentPage,
  pageSize,
  totalCount,
  onPageChange,
  onPageSizeChange,
  clientTags = {},
  tagsLoading,
  tagChoices,
    tagPermissions,
  onTagsChange,
  sortBy,
  sortDirection,
  onSortChange,
  columnSizing,
  onColumnSizingChange,
  recordHref,
  openRecord,
  tableColumns,
}: ClientsListProps) => {
  const { t } = useTranslation('msp/clients');
  const { t: tCommon } = useTranslation('common');
  const { formatDate } = useFormatters();
  const selectedClientSet = React.useMemo(() => new Set(selectedClients), [selectedClients]);
  const rangeSelect = useRangeSelection<IClient>({
    items: filteredClients,
    getId: (client) => client.client_id,
    selectedIds: selectedClientSet,
    onSelectedIdsChange: (next) => setSelectedClients(Array.from(next)),
  });


  const handleRowClick = (client: IClient) => {
    openRecord(`/msp/clients/${client.client_id}`);
  };

    const columns: ColumnDefinition<IClientWithLocation>[] = [
        {
            title: (
                <div className="flex justify-center" onClick={(e) => e.stopPropagation()}>
                  <Checkbox
                    id="select-all-clients"
                    checked={selectedClients.length > 0}
                    onChange={onSelectAll}
                    aria-label={tCommon('common.selectAll', { defaultValue: 'Select all' })}
                  />
                </div>
            ),
            dataIndex: 'checkbox',
            kind: 'selection',
            keep: 'always',
            sortable: false,
            render: (value: string, record: IClient) => {
                const isChecked = rangeSelect.isSelected(record.client_id);
                return (
                    <div onClick={(e) => e.stopPropagation()} className="flex justify-center">
                      <ClientCheckbox
                        clientId={record.client_id}
                        checked={isChecked}
                        onClick={(event) => {
                          event.stopPropagation();
                          rangeSelect.handleSelect(record.client_id, {
                            shiftKey: event.shiftKey,
                            selected: !isChecked,
                          });
                        }}
                      />
                    </div>
                );
            },
        },
        {
            title: t('clientsList.name', { defaultValue: 'Name' }),
            dataIndex: 'client_name',
            kind: 'name',
            keep: 'always',
            render: (text: string, record: IClient) => (
                <div className="flex items-center">
                    <ClientAvatar
                        clientId={record.client_id}
                        clientName={record.client_name}
                        logoUrl={record.logoUrl ?? null}
                        size="sm"
                        className="mr-toolbar flex-shrink-0"
                    />
                    <ClientLink
                      client={record}
                      href={recordHref(`/msp/clients/${record.client_id}`)}
                      onClick={(e) => e.stopPropagation()}
                    />
                </div>
            ),
        },
        {
            title: t('clientsList.created', { defaultValue: 'Created' }),
            dataIndex: 'created_at',
            kind: 'date',
            keep: 7,
            render: (text: string | null, record: IClient) => {
                if (!record.created_at) return t('common.states.na', { defaultValue: 'N/A' });
                return formatDate(record.created_at, { month: 'short', day: 'numeric', year: 'numeric' });
            },
        },
        {
            title: t('clientsList.type', { defaultValue: 'Type' }),
            dataIndex: 'client_type',
            kind: 'text',
            keep: 5,
            render: (text: string | null, record: IClient) => record.client_type
                ? t(`clientsPage.clientTypes.${record.client_type}`, { defaultValue: record.client_type })
                : t('common.states.na', { defaultValue: 'N/A' }),
        },
        {
            title: t('clientsList.phone', { defaultValue: 'Phone' }),
            dataIndex: 'phone_no',
            kind: 'identifier',
            keep: 1,
            render: (text: string | null, record: IClientWithLocation) => (
                <PhoneText
                    value={record.location_phone}
                    extension={record.location_phone_extension}
                    defaultCountry={record.location_country_code}
                    fallback={t('common.states.na', { defaultValue: 'N/A' })}
                />
            ),
        },
        {
            title: t('clientsList.address', { defaultValue: 'Address' }),
            dataIndex: 'address',
            kind: 'longText',
            keep: 4,
            render: (text: string | null, record: IClient) => {
                const client = record as any;
                const addressParts = [
                    client.address_line1,
                    client.address_line2,
                    client.city,
                    client.state_province
                ].filter(Boolean);
                const fullAddress = addressParts.length > 0 ? addressParts.join(', ') : t('common.states.na', { defaultValue: 'N/A' });
                return <span className="break-words" title={fullAddress}>{fullAddress}</span>;
            },
        },
        {
            title: t('clientsList.accountManager', { defaultValue: 'Account manager' }),
            dataIndex: 'account_manager_full_name',
            kind: 'person',
            keep: 2,
            render: (text: string | undefined, record: IClient) =>
                <span className="break-words" title={record.account_manager_full_name ?? ''}>{record.account_manager_full_name || t('common.states.na', { defaultValue: 'N/A' })}</span>,
        },
        {
            title: t('clientsList.url', { defaultValue: 'URL' }),
            dataIndex: 'url',
            kind: 'text',
            keep: 6,
            render: (text: string | null, record: IClient) => (
                record.url && record.url.trim() !== '' ? (
                    <a href={record.url.startsWith('http') ? record.url : `https://${record.url}`} target="_blank" rel="noopener noreferrer" className="text-[rgb(var(--color-primary-600))] dark:text-[rgb(var(--color-primary-300))] hover:underline whitespace-normal break-words block" title={record.url}>
                        {record.url}
                    </a>
                ) : t('common.states.na', { defaultValue: 'N/A' })
            ),
        },
        {
            title: t('clientsList.tags', { defaultValue: 'Tags' }),
            dataIndex: 'tags',
            kind: 'tags',
            keep: 3,
            render: (value: string, record: IClient) => {
                if (!record.client_id || !onTagsChange) return null;
                
                const initialTags = clientTags[record.client_id] || [];
                
                return (
                    <div onClick={(e) => e.stopPropagation()}>
                        <TagManager
                            entityId={record.client_id}
                            entityType="client"
                            sharedChoices={tagChoices}
                            permissions={tagPermissions}
                            initialTags={initialTags}
                            onTagsChange={(tags) => onTagsChange(record.client_id, tags)}
                        />
                    </div>
                );
            },
        },
        ...OPTIONAL_CLIENT_COLUMNS.map(({ id, labelKey, label }): ColumnDefinition<IClientWithLocation> => ({
            title: t(labelKey, { defaultValue: label }),
            dataIndex: id,
            kind: 'text',
            sortable: false,
            render: (value: string | null | undefined) => value || t('common.states.na', { defaultValue: 'N/A' }),
        })),
        {
            title: t('clientsList.actions', { defaultValue: 'Actions' }),
            dataIndex: 'actions',
            kind: 'actions',
            keep: 'always',
            render: (value: string, record: IClient) => (
                // Wrap DropdownMenu in a div and stop propagation on its click
                <div onClick={(e) => e.stopPropagation()}>
                    <DropdownMenu.Root>
                        <DropdownMenu.Trigger asChild>
                            <Button
                                variant="ghost"
                                id="clients-actions-menu"
                                size="sm"
                                className="h-control w-control p-0"
                            >
                                <span className="sr-only">{t('clientsList.openMenu', { defaultValue: 'Open menu' })}</span>
                                <MoreVertical className="h-4 w-4" />
                            </Button>
                        </DropdownMenu.Trigger>
                        <DropdownMenu.Content 
                            align="end" 
                            className="bg-[rgb(var(--color-card))] rounded-md shadow-lg p-1 border border-[rgb(var(--color-border-200))] min-w-[120px] z-50"
                        >
                            {onQuickView && (
                                <DropdownMenu.Item 
                                    className="px-2 py-1 text-sm cursor-pointer hover:bg-[rgb(var(--color-border-100))] flex items-center rounded"
                                    onSelect={() => onQuickView(record)}
                                >
                                    <ExternalLink size={14} className="mr-toolbar" />
                                    {t('clientsList.quickView', { defaultValue: 'Quick view' })}
                                </DropdownMenu.Item>
                            )}
                            <DropdownMenu.Item 
                                className="px-2 py-1 text-sm cursor-pointer hover:bg-[rgb(var(--color-border-100))] flex items-center rounded"
                                onSelect={() => handleEditClient(record.client_id)}
                            >
                                <Pencil size={14} className="mr-toolbar" />
                                {t('common.actions.edit', { defaultValue: 'Edit' })}
                            </DropdownMenu.Item>
                            {!(record as any).is_default && (
                                <DropdownMenu.Item 
                                    className="px-2 py-1 text-sm cursor-pointer hover:bg-red-100 dark:hover:bg-red-950/50 text-red-600 dark:text-red-400 flex items-center rounded"
                                    onSelect={() => handleDeleteClient(record)}
                                >
                                    <Trash2 size={14} className="mr-toolbar" />
                                    {t('common.actions.delete', { defaultValue: 'Delete' })}
                                </DropdownMenu.Item>
                            )}
                        </DropdownMenu.Content>
                    </DropdownMenu.Root>
                </div>
            ),
        },
    ];

    return (
        <div className="w-full">
            <DataTable
                id="clients-table"
                persistPageSize={false}
                data={filteredClients}
                columns={columns}
                cellsLoading={tagsLoading}
                onRowClick={handleRowClick}
                pagination={true}
                currentPage={currentPage}
                pageSize={pageSize}
                totalItems={totalCount}
                onPageChange={onPageChange}
                onItemsPerPageChange={onPageSizeChange}
                rowClassName={(record: IClient) =>
                  record.client_id && selectedClients.includes(record.client_id) ? 'bg-table-selected' : ''
                }
                manualSorting={true}
                sortBy={sortBy}
                sortDirection={sortDirection}
                onSortChange={onSortChange}
                columnSizing={columnSizing}
                onColumnSizingChange={onColumnSizingChange}
                {...tableColumns}
            />
        </div>
    );
};

export default ClientsList;
