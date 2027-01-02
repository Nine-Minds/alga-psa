import React, { useState } from 'react';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { ColumnDefinition, IService, IServiceCategory } from '@alga-psa/types';
import { Input } from '@alga-psa/ui/components/Input';
import { Pencil, Trash2, Check, X } from 'lucide-react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useCurrencyFormat } from '@alga-psa/ui/lib';

interface ServiceCatalogProps {
    services: IService[];
    serviceCategories: IServiceCategory[];
    onEdit: (service: IService) => void;
    onDelete: (serviceId: string) => void;
    onAdd: () => void;
}

const ServiceCatalog: React.FC<ServiceCatalogProps> = ({
    services,
    serviceCategories,
    onEdit,
    onDelete,
    onAdd
}) => {
    const { t } = useTranslation('msp/clients');
    const { money } = useCurrencyFormat();
    const [editingId, setEditingId] = useState<string | null>(null);
    const [editingName, setEditingName] = useState<string>('');
    const [showDeleteDialog, setShowDeleteDialog] = useState(false);
    const [serviceToDelete, setServiceToDelete] = useState<string | null>(null);

    // Pagination state
    const [currentPage, setCurrentPage] = useState(1);
    const [pageSize, setPageSize] = useState(10);

    // Handle page size change - reset to page 1
    const handlePageSizeChange = (newPageSize: number) => {
        setPageSize(newPageSize);
        setCurrentPage(1);
    };

    const handleStartEdit = (service: IService) => {
        setEditingId(service.service_id);
        setEditingName(service.service_name);
    };

    const handleSaveEdit = (service: IService) => {
        onEdit({
            ...service,
            service_name: editingName
        });
        setEditingId(null);
        setEditingName('');
    };

    const handleCancelEdit = () => {
        setEditingId(null);
        setEditingName('');
    };

    const columns: ColumnDefinition<IService>[] = [
        {
            title: t('serviceCatalog.serviceName', { defaultValue: 'Service name' }),
            dataIndex: 'service_name',
            kind: 'name',
            render: (value, record) => {
                if (editingId === record.service_id) {
                    return (
                        <div className="w-full">
                            <Input
                                value={editingName}
                                onChange={(e) => setEditingName(e.target.value)}
                                className="w-full"
                                autoFocus
                            />
                        </div>
                    );
                }
                return <span className="text-[rgb(var(--color-text-700))]">{value}</span>;
            },
        },
        {
            title: t('serviceCatalog.defaultRate', { defaultValue: 'Default rate' }),
            dataIndex: 'default_rate',
            kind: 'number',
            keep: 1,
            render: (value) => (
                <span className="text-[rgb(var(--color-text-700))]">
                    {money(Math.round(Number(value) * 100))}
                </span>
            ),
        },
        {
            title: t('serviceCatalog.unitOfMeasure', { defaultValue: 'Unit of measure' }),
            dataIndex: 'unit_of_measure',
            kind: 'text',
            keep: 3,
            render: (value) => (
                <span className="text-[rgb(var(--color-text-700))] capitalize">
                    {value}
                </span>
            ),
        },
        {
            title: t('serviceCatalog.category', { defaultValue: 'Category' }),
            dataIndex: 'category_id',
            kind: 'text',
            keep: 2,
            render: (value, record) => (
                <span className="text-[rgb(var(--color-text-700))]">
                    {serviceCategories.find(cat => cat.category_id === value)?.category_name}
                </span>
            ),
        },
        {
            title: t('serviceCatalog.actions', { defaultValue: 'Actions' }),
            dataIndex: 'service_id',
            kind: 'actions',
            keep: 'always',
            render: (value, record) => (
                <div className="flex items-center space-x-toolbar">
                    {editingId === record.service_id ? (
                        <>
                            <Button
                                id={`save-service-${record.service_id}`}
                                variant="ghost"
                                size="icon-xs"
                                onClick={() => handleSaveEdit(record)}
                                className="hover:bg-[rgb(var(--color-primary-50))]"
                            >
                                <Check className="h-4 w-4 text-[rgb(var(--color-primary-600))]" />
                            </Button>
                            <Button
                                id={`cancel-edit-service-${record.service_id}`}
                                variant="ghost"
                                size="icon-xs"
                                onClick={handleCancelEdit}
                                className="hover:bg-[rgb(var(--color-accent-50))]"
                            >
                                <X className="h-4 w-4 text-[rgb(var(--color-accent-600))]" />
                            </Button>
                        </>
                    ) : (
                        <>
                            <Button
                                id={`edit-service-${record.service_id}`}
                                variant="ghost"
                                size="icon-xs"
                                onClick={() => handleStartEdit(record)}
                                className="hover:bg-[rgb(var(--color-border-100))]"
                            >
                                <Pencil className="h-4 w-4 text-[rgb(var(--color-text-600))]" />
                            </Button>
                            <Button
                                id={`delete-service-${record.service_id}`}
                                variant="ghost"
                                size="icon-xs"
                                onClick={() => {
                                  setServiceToDelete(value!);
                                  setShowDeleteDialog(true);
                                }}
                                className="hover:bg-[rgb(var(--color-accent-50))]"
                            >
                                <Trash2 className="h-4 w-4 text-[rgb(var(--color-accent-600))]" />
                            </Button>
                        </>
                    )}
                </div>
            ),
        },
    ];

    return (
        <div className="space-y-field">
            <div className="flex items-center justify-between mb-head">
                <h3 className="text-lg font-semibold text-[rgb(var(--color-text-900))]">
                    {t('serviceCatalog.title', { defaultValue: 'Service catalog' })}
                </h3>
                <CreateButton
                    id="add-new-service-button"
                    onClick={onAdd}
                    size="sm"
                    className="bg-[rgb(var(--color-primary-500))] hover:bg-[rgb(var(--color-primary-600))]"
                    label={t('serviceCatalog.addNewService', { defaultValue: 'New service' })}
                />
            </div>
            <div className="rounded-lg border border-[rgb(var(--color-border-200))]">
                <DataTable
                    id="client-service-catalog-table"
                    data={services}
                    columns={columns}
                    pagination={true}
                    currentPage={currentPage}
                    onPageChange={setCurrentPage}
                    pageSize={pageSize}
                    onItemsPerPageChange={handlePageSizeChange}
                />
            </div>
            <ConfirmationDialog
              isOpen={showDeleteDialog}
              onClose={() => setShowDeleteDialog(false)}
              onConfirm={() => {
                if (serviceToDelete) {
                  onDelete(serviceToDelete);
                  setShowDeleteDialog(false);
                  setServiceToDelete(null);
                }
              }}
              title={t('serviceCatalog.deleteTitle', { defaultValue: 'Delete service' })}
              message={t('serviceCatalog.deleteMessage', { defaultValue: 'Are you sure you want to delete this service? This action cannot be undone.' })}
              confirmLabel={t('serviceCatalog.delete', { defaultValue: 'Delete' })}
            />
        </div>
    );
};

export default ServiceCatalog;
