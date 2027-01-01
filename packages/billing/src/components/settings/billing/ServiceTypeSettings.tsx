'use client';

import React, { useState, useEffect } from 'react';
import { Switch } from '@alga-psa/ui/components/Switch';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Input } from '@alga-psa/ui/components/Input';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { MoreVertical } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from '@alga-psa/ui/components/DropdownMenu';
import { IServiceType, IStandardServiceType } from '@alga-psa/types';
import { ColumnDefinition } from '@alga-psa/types';
import { 
    getServiceTypesForSelection, 
    getAllServiceTypes,
    createServiceType, 
    updateServiceType, 
    deleteServiceType 
} from '../../../actions/serviceActions';
import { getAvailableReferenceData, importReferenceData, checkImportConflicts, ImportConflict } from '@alga-psa/reference-data/actions/referenceDataActions';
import { toast } from 'react-hot-toast';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { ListPage, ListPageActions } from '@alga-psa/ui/components/ListToolbar';
import { PageHeaderActions } from '@alga-psa/ui/components/PageHeaderActions';
import { Form } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import { RadioGroup } from '@alga-psa/ui/components/RadioGroup';

// Type for the data returned by getServiceTypesForSelection
type ServiceTypeSelectionItem = {
  id: string;
  name: string;
  is_standard: boolean;
};

const ServiceTypeSettings: React.FC = () => {
  const { t } = useTranslation('msp/billing-settings');
  const [allTypes, setAllTypes] = useState<ServiceTypeSelectionItem[]>([]);
  const [tenantTypes, setTenantTypes] = useState<IServiceType[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // State for Add/Edit Dialog
  const [savingType, setSavingType] = useState(false);
  const [isEditDialogOpen, setIsEditDialogOpen] = useState(false);
  const [editingType, setEditingType] = useState<Partial<IServiceType> | null>(null); // Partial for add/edit

  // State for Delete Dialog
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);
  const [typeToDelete, setTypeToDelete] = useState<IServiceType | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  // Pagination state
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);

  // State for Import Dialog
  const [showImportDialog, setShowImportDialog] = useState(false);
  const [availableReferenceTypes, setAvailableReferenceTypes] = useState<IStandardServiceType[]>([]);
  const [selectedImportTypes, setSelectedImportTypes] = useState<string[]>([]);
  const [importConflicts, setImportConflicts] = useState<ImportConflict[]>([]);
  const [conflictResolutions, setConflictResolutions] = useState<Record<string, { action: 'skip' | 'rename' | 'reorder', newName?: string, newOrder?: number }>>({});

  const fetchTypes = async () => {
    setLoading(true);
    setError(null);
    try {
      // Fetch the service types for selection (includes standard types)
      const fetchedTypes = await getServiceTypesForSelection();
      if (isActionMessageError(fetchedTypes) || isActionPermissionError(fetchedTypes)) {
        setAllTypes([]);
        setTenantTypes([]);
        setError(getErrorMessage(fetchedTypes));
        return;
      }
      setAllTypes(fetchedTypes);
      
      // Fetch all tenant service types with full data including order_number
      const tenantServiceTypes = await getAllServiceTypes();
      if (isActionMessageError(tenantServiceTypes) || isActionPermissionError(tenantServiceTypes)) {
        setTenantTypes([]);
        setError(getErrorMessage(tenantServiceTypes));
        return;
      }
      
      // Sort by order_number
      tenantServiceTypes.sort((a, b) => a.order_number - b.order_number);
      
      setTenantTypes(tenantServiceTypes);
    } catch (fetchError) {
      console.error("Error fetching service types:", fetchError);
      setError(
        fetchError instanceof Error
          ? fetchError.message
          : t('serviceTypes.errors.fetch', { defaultValue: 'Failed to fetch service types' })
      );
    } finally {
      setLoading(false);
    }
  };

  // Handle page size change - reset to page 1
  const handlePageSizeChange = (newPageSize: number) => {
    setPageSize(newPageSize);
    setCurrentPage(1);
  };

  useEffect(() => {
    fetchTypes();
  }, []);

  // --- Dialog Handlers ---
  const handleOpenAddDialog = () => {
    // Calculate next order number
    const maxOrder = tenantTypes.reduce((max, t) => Math.max(max, t.order_number || 0), 0);
    const nextOrder = maxOrder + 1;
    
    setEditingType({ order_number: nextOrder }); // Empty object for add mode with suggested order
    setSaveError(null);
    setIsEditDialogOpen(true);
  };

  const handleOpenEditDialog = (type: IServiceType) => {
    setEditingType({ ...type }); // Copy type data for editing
    setSaveError(null);
    setIsEditDialogOpen(true);
  };

  const handleCloseEditDialog = () => {
    setIsEditDialogOpen(false);
    setEditingType(null);
    setError(null); // Clear errors on close
    setSaveError(null);
  };

  const typeWithSameOrder = editingType
    ? tenantTypes.find((type) => type.order_number === editingType.order_number && type.id !== editingType.id)
    : undefined;

  const submitType = async (action: () => Promise<void>) => {
    if (savingType) return;
    setSavingType(true);
    try {
      await action();
    } finally {
      setSavingType(false);
    }
  };

  const handleSaveType = async () => {
    if (!editingType) return;
    setSaveError(null);

    try {
      if (editingType.id) { // Update existing
        // Prepare update data (exclude non-updatable fields)
        const { id, tenant, created_at, updated_at, ...updateData } = editingType;
        const result = await updateServiceType(id, updateData);
        if (isActionMessageError(result) || isActionPermissionError(result)) {
          setSaveError(getErrorMessage(result));
          return;
        }
      } else { // Create new
        // Prepare create data with required fields
        // We've already validated these fields exist above
        const createData = {
            name: editingType.name!,
            description: editingType.description || null,
            is_active: editingType.is_active ?? true, // Default to active
            order_number: editingType.order_number!,
        };
        const result = await createServiceType(createData);
        if (isActionMessageError(result) || isActionPermissionError(result)) {
          setSaveError(getErrorMessage(result));
          return;
        }
      }
      handleCloseEditDialog();
      await fetchTypes(); // Refresh list
    } catch (caught) {
          console.error("Error saving service type:", caught);
          const errorMessage = caught instanceof Error
            ? caught.message
        : t('serviceTypes.errors.save', { defaultValue: 'Failed to save service type' });
      setSaveError(errorMessage);
    }
  };

  const handleOpenDeleteDialog = (type: IServiceType) => {
    setTypeToDelete(type);
    setIsDeleteDialogOpen(true);
  };

  const handleCloseDeleteDialog = () => {
    setIsDeleteDialogOpen(false);
    setTypeToDelete(null);
  };

  const handleConfirmDelete = async () => {
    // If there's already an error and the user clicks "Close", just close the dialog
    if (error && error.includes("in use")) {
      handleCloseDeleteDialog();
      return;
    }
    
    if (!typeToDelete) return;
    setError(null);
    try {
      const result = await deleteServiceType(typeToDelete.id);
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        setError(getErrorMessage(result));
        return;
      }
      handleCloseDeleteDialog();
      await fetchTypes(); // Refresh list
    } catch (deleteError) {
      console.error("Error deleting service type:", deleteError);
      
      // Get the specific error message
      const errorMessage = deleteError instanceof Error
        ? deleteError.message
        : t('serviceTypes.errors.delete', { defaultValue: 'Failed to delete service type' });
      
      // Set the error message to be displayed
      setError(errorMessage);
      
      // Keep the delete dialog open if it's a constraint violation
      // so the user can see which service type couldn't be deleted
      if (errorMessage.includes("in use")) {
        // Don't close the dialog so user can see which type has the error
      } else {
        handleCloseDeleteDialog();
      }
    }
  };

  // Import functionality
  const handleCheckConflicts = async () => {
    if (selectedImportTypes.length === 0) return;

    try {
      const conflicts = await checkImportConflicts('service_types', selectedImportTypes);
      setImportConflicts(conflicts);
      
      if (conflicts.length === 0) {
        // No conflicts, proceed with import
        await handleImport();
      }
    } catch (error) {
      console.error('Failed to check service type import conflicts:', error);
      handleError(t('serviceTypes.errors.checkConflicts', {
        defaultValue: 'Failed to check conflicts'
      }));
    }
  };

  const handleImport = async () => {
    if (selectedImportTypes.length === 0) return;
    try {
      const result = await importReferenceData('service_types', selectedImportTypes, undefined, conflictResolutions);
      
      if (result.imported.length > 0) {
        toast.success(t('serviceTypes.toast.importedCount', {
          count: result.imported.length,
          defaultValue: 'Imported {{count}} service type'
        }));
      }
      
      if (result.skipped.length > 0) {
        const skippedMessage = (result.skipped as any[]).map((s: any) => t('serviceTypes.toast.skippedItem', {
          defaultValue: '{{name}}: {{reason}}',
          name: s.name,
          reason: s.reason
        })).join(', ');
        toast(skippedMessage, { icon: 'ℹ️' });
      }
      
      setShowImportDialog(false);
      setSelectedImportTypes([]);
      setImportConflicts([]);
      setConflictResolutions({});
      await fetchTypes();
    } catch (error) {
      console.error('Failed to import service types:', error);
      handleError(t('serviceTypes.errors.import', {
        defaultValue: 'Failed to import service types'
      }));
    }
  };

  // --- Column Definitions ---
  const tenantColumns: ColumnDefinition<IServiceType>[] = [
    { 
      title: t('common.columns.name', { defaultValue: 'Name' }),
      dataIndex: 'name',
      kind: 'name',
    },
    {
      title: t('common.columns.description', { defaultValue: 'Description' }),
      dataIndex: 'description',
      kind: 'longText',
      keep: 1,
      render: (value) => value || t('common.emptyValue', { defaultValue: '-' }) 
    },
    { 
      title: t('common.columns.order', { defaultValue: 'Order' }),
      dataIndex: 'order_number',
      kind: 'number',
      keep: 2,
    },
    {
      title: t('common.columns.actions', { defaultValue: 'Actions' }),
      dataIndex: 'id',
      kind: 'actions',
      keep: 'always',
      render: (id, record) => (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              className="h-8 w-8 p-0"
              id={`servicetype-actions-${id}`}
              onClick={(e) => e.stopPropagation()}
            >
              <span className="sr-only">{t('common.a11y.openMenu', { defaultValue: 'Open menu' })}</span>
              <MoreVertical className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              id={`edit-servicetype-${id}`}
              onClick={(e) => {
                e.stopPropagation();
                handleOpenEditDialog(record);
              }}
            >
              {t('common.actions.edit', { defaultValue: 'Edit' })}
            </DropdownMenuItem>
            <DropdownMenuItem
              id={`delete-servicetype-${id}`}
              className="text-red-600 focus:text-red-600"
              onClick={(e) => {
                e.stopPropagation();
                handleOpenDeleteDialog(record);
              }}
            >
              {t('common.actions.delete', { defaultValue: 'Delete' })}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ),
    },
  ];

  if (loading) {
    return <div>{t('serviceTypes.loading', { defaultValue: 'Loading service types...' })}</div>;
  }

  return (
    <ListPage edge="shell">
      <PageHeaderActions>
        <ListPageActions
          id="service-types"
          secondary={[{
            id: 'import-service-types-button',
            label: t('serviceTypes.actions.importFromStandard', {
              defaultValue: 'Import from standard service types'
            }),
            onSelect: async () => {
              const available = await getAvailableReferenceData('service_types');
              setAvailableReferenceTypes(available);
              setSelectedImportTypes([]);
              setShowImportDialog(true);
            },
          }]}
          primary={
            <CreateButton id="add-custom-service-type-button" onClick={handleOpenAddDialog} label={t('serviceTypes.actions.add', { defaultValue: 'New service type' })} />
          }
        />
      </PageHeaderActions>
      <DataTable
        columns={tenantColumns}
        data={tenantTypes}
        pagination={true}
        currentPage={currentPage}
        onPageChange={setCurrentPage}
        pageSize={pageSize}
        onItemsPerPageChange={handlePageSizeChange}
        onRowClick={handleOpenEditDialog}
        id="service-types-table"
      />

      {/* Add/Edit Dialog */}
      <Dialog
        isOpen={isEditDialogOpen}
        onClose={handleCloseEditDialog}
        title={editingType?.id
          ? t('serviceTypes.dialog.editTitle', { defaultValue: 'Edit custom service type' })
          : t('serviceTypes.dialog.addTitle', { defaultValue: 'New custom service type' })}
        footer={
          <FormActions
            id="service-type"
            cancelId="cancel-edit-type-button"
            saveId="save-type-button"
            mode={editingType?.id ? 'edit' : 'create'}
            onCancel={handleCloseEditDialog}
            isSaving={savingType}
            form="service-type-edit-form"
          />
        }
      >
        <Form id="service-type-edit-form" onSubmit={() => submitType(handleSaveType)} error={saveError}>
          <FormField
            label={t('serviceTypes.fields.name.label', { defaultValue: 'Name' })}
            required
            error={editingType?.name?.trim() ? null : t('common:form.missing.enterName', { defaultValue: 'Enter a name.' })}
          >
            <Input
              id="typeName"
              value={editingType?.name || ''}
              onChange={(e) => {
                setEditingType({ ...editingType, name: e.target.value });
              }}
              placeholder={t('serviceTypes.fields.name.placeholder', {
                defaultValue: 'e.g., Custom support tier'
              })}
            />
          </FormField>
          <FormField
            label={t('serviceTypes.fields.description.label', { defaultValue: 'Description' })}
          >
            <TextArea
              id="typeDescription"
              value={editingType?.description || ''}
              onChange={(e) => setEditingType({ ...editingType, description: e.target.value })}
              placeholder={t('serviceTypes.fields.description.placeholder', {
                defaultValue: 'Describe this service type'
              })}
            />
          </FormField>
          <FormField
            label={t('serviceTypes.fields.displayOrder.label', { defaultValue: 'Display order' })}
            required
            help={<>{t('serviceTypes.fields.displayOrder.help', {
              defaultValue: 'Controls the order in which service types appear in dropdown menus throughout the platform. Lower numbers appear first.'
            })}{tenantTypes.length > 0 && (
              <span className="block">
                {t('serviceTypes.fields.displayOrder.usedOrders', {
                  defaultValue: 'Used orders: {{orders}}',
                  orders: tenantTypes
                    .filter(t => t.id !== editingType?.id)
                    .map(t => t.order_number)
                    .sort((a, b) => a - b)
                    .join(', ')
                })}
              </span>
            )}</>}
            error={!editingType?.order_number && editingType?.order_number !== 0
              ? t('common:form.missing.enterDisplayOrder', { defaultValue: 'Enter a display order.' })
              : typeWithSameOrder
                ? t('serviceTypes.validation.orderInUse', {
                  defaultValue: 'Order {{order}} is already used by "{{name}}"',
                  order: editingType.order_number,
                  name: typeWithSameOrder.name
                })
                : null}
          >
            <NumericInput
              id="order-number"
              maxDecimals={0}
              value={editingType?.order_number || undefined}
              onChange={(order) => {
                setEditingType({ ...editingType, order_number: order });
              }}
            />
          </FormField>
        </Form>
      </Dialog>

      {/* Delete Confirmation Dialog */}
      <ConfirmationDialog
        isOpen={isDeleteDialogOpen}
        onClose={handleCloseDeleteDialog}
        onConfirm={handleConfirmDelete}
        title={t('serviceTypes.dialog.deleteTitle', { defaultValue: 'Delete service type' })}
        message={
          error && error.includes("in use")
            ? t('serviceTypes.delete.errorPrefix', {
              defaultValue: 'Error: {{error}}',
              error
            })
            : t('serviceTypes.delete.message', {
              defaultValue: 'Are you sure you want to delete the service type "{{name}}"? This cannot be undone.',
              name: typeToDelete?.name || ''
            })
        }
        confirmLabel={error && error.includes("in use")
          ? t('serviceTypes.actions.close', { defaultValue: 'Close' })
          : t('common.actions.delete', { defaultValue: 'Delete' })}
        cancelLabel={t('common.actions.cancel', { defaultValue: 'Cancel' })}
      />

      {/* Import Dialog */}
      <Dialog
        isOpen={showImportDialog && importConflicts.length === 0}
        onClose={() => {
          setShowImportDialog(false);
          setSelectedImportTypes([]);
        }}
        title={t('serviceTypes.import.title', { defaultValue: 'Import standard service types' })}
        footer={
          availableReferenceTypes.length === 0 ? undefined : (
            <FormActions
              id="service-type-settings-2"
              cancelId="cancel-import-service-types"
              saveId="confirm-import-service-types"
              mode="create"
              saveLabel={t('common.actions.importSelected', { defaultValue: 'Import selected' })}
              onCancel={() => {
                setShowImportDialog(false);
                setSelectedImportTypes([]);
              }}
              isSaving={savingType}
              form="service-type-settings-2-form"
            />
          )
        }
      >
        <Form id="service-type-settings-2-form" onSubmit={() => submitType(handleCheckConflicts)}>
          {availableReferenceTypes.length === 0 ? (
            <p className="text-muted-foreground">
              {t('serviceTypes.import.empty', {
                defaultValue: 'No standard service types available to import.'
              })}
            </p>
          ) : (
            <FormField
              label={t('serviceTypes.import.description', {
                defaultValue: 'Select standard service types to import into your organization:'
              })}
              error={selectedImportTypes.length > 0 ? null : t('common:form.missing.selectItem', { defaultValue: 'Select at least one item.' })}
            >
              <div className="border rounded-md">
                {/* Table Header */}
                <div className="flex items-center space-x-toolbar p-2 bg-muted/50 font-medium text-sm border-b">
                  <div className="w-8"></div> {/* Checkbox column */}
                  <div className="flex-1">{t('common.columns.name', { defaultValue: 'Name' })}</div>
                  <div className="w-16 text-center">{t('common.columns.order', { defaultValue: 'Order' })}</div>
                </div>
                {/* Table Body */}
                <div className="max-h-[300px] overflow-y-auto">
                  {availableReferenceTypes.map((type) => (
                    <label
                      key={type.id}
                      className="flex items-center space-x-toolbar p-2 hover:bg-muted/50 border-b last:border-b-0 cursor-pointer"
                    >
                      <div className="w-8">
                        <Checkbox
                          id={`import-service-type-${type.id}`}
                          checked={selectedImportTypes.includes(type.id)}
                          onChange={(e) => {
                            if ((e.target as HTMLInputElement).checked) {
                              setSelectedImportTypes([...selectedImportTypes, type.id]);
                            } else {
                              setSelectedImportTypes(selectedImportTypes.filter(id => id !== type.id));
                            }
                          }}
                          className="rounded border-[rgb(var(--color-border-300))]"
                        />
                      </div>
                      <div className="flex-1">{type.name}</div>
                      <div className="w-16 text-center text-sm text-muted-foreground">
                        {type.display_order}
                      </div>
                    </label>
                  ))}
                </div>
              </div>
            </FormField>
          )}
        </Form>
      </Dialog>

      {/* Conflict Resolution Dialog */}
      <Dialog
        isOpen={importConflicts.length > 0}
        onClose={() => {
          setImportConflicts([]);
          setConflictResolutions({});
        }}
        title={t('import.title', { defaultValue: 'Resolve import conflicts' })}
        footer={
          <FormActions
            id="service-type-settings-3"
            cancelId="cancel-resolve-conflicts"
            saveId="confirm-import-with-resolutions"
            mode="create"
            saveLabel={t('common.actions.importWithResolutions', { defaultValue: 'Import with resolutions' })}
            onCancel={() => {
              setImportConflicts([]);
              setConflictResolutions({});
            }}
            isSaving={savingType}
            form="service-type-settings-3-form"
          />
        }
      >
        <Form id="service-type-settings-3-form" onSubmit={() => submitType(handleImport)}>
          <p className="text-sm text-muted-foreground">
            {t('serviceTypes.conflicts.description', {
              defaultValue: 'The following items have conflicts that need to be resolved:'
            })}
          </p>
          <div className="space-y-block max-h-[400px] overflow-y-auto">
            {importConflicts.map((conflict) => {
              const itemId = conflict.referenceItem.id;
              const resolution = conflictResolutions[itemId] || { action: 'skip' };

              return (
                <div key={itemId} className="border rounded-lg p-tile space-y-block">
                  <div>
                    <p className="font-medium">{conflict.referenceItem.name}</p>
                    <p className="text-sm text-muted-foreground">
                      {conflict.conflictType === 'name'
                        ? t('serviceTypes.conflicts.nameExists', {
                          defaultValue: 'Conflict: Name already exists'
                        })
                        : t('serviceTypes.conflicts.orderInUse', {
                          defaultValue: 'Conflict: Order {{order}} is already in use',
                          order: conflict.referenceItem.order_number || conflict.referenceItem.display_order
                        })}
                    </p>
                  </div>

                  <div className="space-y-field">
                    <RadioGroup
                      name={`conflict-${itemId}`}
                      value={resolution.action}
                      onChange={(action) => setConflictResolutions({
                        ...conflictResolutions,
                        [itemId]: action === 'rename'
                          ? { action, newName: conflict.referenceItem.name + ' (2)' }
                          : action === 'reorder'
                            ? { action, newOrder: conflict.suggestedOrder }
                            : { action: 'skip' }
                      })}
                      options={[
                        { value: 'skip', label: t('import.skipItem', { defaultValue: 'Skip this item' }) },
                        conflict.conflictType === 'name'
                          ? { value: 'rename', label: t('serviceTypes.conflicts.rename', { defaultValue: 'Import with different name:' }) }
                          : { value: 'reorder', label: t('serviceTypes.conflicts.reorder', { defaultValue: 'Import with different order:' }) }
                      ]}
                    />
                    {resolution.action === 'rename' && (
                      <FormField label={t('common:form.label.name', 'Name')}>
                        <Input
                          value={resolution.newName || ''}
                          onChange={(e) => setConflictResolutions({
                            ...conflictResolutions,
                            [itemId]: { ...resolution, newName: e.target.value }
                          })}
                        />
                      </FormField>
                    )}
                    {resolution.action === 'reorder' && (
                      <NumericInput
                        aria-label={t('serviceTypes.conflicts.reorder', { defaultValue: 'Import with different order:' })}
                        maxDecimals={0}
                        value={resolution.newOrder || undefined}
                        onChange={(order) => setConflictResolutions({
                          ...conflictResolutions,
                          [itemId]: { ...resolution, newOrder: order }
                        })}
                      />
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </Form>
      </Dialog>
    </ListPage>
  );
};

export default ServiceTypeSettings;
