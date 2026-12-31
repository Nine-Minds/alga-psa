'use client'


import { FormFieldBoundary } from '@alga-psa/ui/components/FormFieldContext';
import { FormField } from '@alga-psa/ui/components/FormField';
import { Form } from '@alga-psa/ui/components/Form';
import { RadioGroup } from '@alga-psa/ui/components/RadioGroup';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import React, { useState, useEffect } from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Lock, MoreVertical } from "lucide-react";
import { IInteractionType, ISystemInteractionType } from '@alga-psa/types';
import {
  getAllInteractionTypes,
  deleteInteractionType,
  getSystemInteractionTypes
} from '@alga-psa/clients/actions/interactionTypeActions';
import { getAvailableReferenceData, importReferenceData, checkImportConflicts, ImportConflict } from '@alga-psa/reference-data/actions/referenceDataActions';
import { toast } from 'react-hot-toast';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Input } from '@alga-psa/ui/components/Input';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { SettingsRow, SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { ColumnDefinition } from '@alga-psa/types';
import { DeleteEntityDialog } from '@alga-psa/ui';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { QuickAddInteractionType } from './QuickAddInteractionType';
import InteractionIcon from '@alga-psa/ui/components/InteractionIcon';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from '@alga-psa/ui/components/DropdownMenu';
import { useDeletionValidation } from '@alga-psa/auth/hooks/useDeletionValidation';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

const isReturnedActionError = (value: unknown): value is ActionMessageError | ActionPermissionError =>
  isActionMessageError(value) || isActionPermissionError(value);

const InteractionTypesSettings: React.FC = () => {
  const { t } = useTranslation('msp/settings');
  const [interactionTypes, setInteractionTypes] = useState<IInteractionType[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [deleteDialog, setDeleteDialog] = useState<{
    isOpen: boolean;
    typeId: string;
    typeName: string;
  }>({
    isOpen: false,
    typeId: '',
    typeName: ''
  });
  const {
    validate: validateDeletion,
    reset: resetDeletionValidation,
    validationResult: deleteValidation,
    isValidating: isDeleteValidating
  } = useDeletionValidation('interaction_type');
  const [isDeleteProcessing, setIsDeleteProcessing] = useState(false);
  const [showAddDialog, setShowAddDialog] = useState(false);
  const [editingType, setEditingType] = useState<IInteractionType | null>(null);
  
  // State for Import Dialog
  const importing = React.useRef(false);
  const [isImporting, setIsImporting] = useState(false);
  const [showImportDialog, setShowImportDialog] = useState(false);
  const [availableReferenceTypes, setAvailableReferenceTypes] = useState<IInteractionType[]>([]);
  const [selectedImportTypes, setSelectedImportTypes] = useState<string[]>([]);
  const [importConflicts, setImportConflicts] = useState<ImportConflict[]>([]);
  const [conflictResolutions, setConflictResolutions] = useState<Record<string, { action: 'skip' | 'rename' | 'reorder', newName?: string, newOrder?: number }>>({});

  useEffect(() => {
    fetchTypes();
  }, []);

  const fetchTypes = async () => {
    try {
      setLoading(true);
      const allTypes = await getAllInteractionTypes();
      if (isReturnedActionError(allTypes)) {
        setInteractionTypes([]);
        setError(getErrorMessage(allTypes));
        return;
      }
      setInteractionTypes(allTypes);
      setError(null);
    } catch (error) {
      console.error('Error fetching types:', error);
      setError(t('interactions.types.messages.error.fetchFailed'));
    } finally {
      setLoading(false);
    }
  };

  const startEditing = (type: IInteractionType) => {
    setEditingType(type);
    setError(null);
  };

  const resetDeleteDialog = () => {
    setDeleteDialog({ isOpen: false, typeId: '', typeName: '' });
    resetDeletionValidation();
    setIsDeleteProcessing(false);
  };

  const openDeleteDialog = async (type: IInteractionType) => {
    setDeleteDialog({ isOpen: true, typeId: type.type_id, typeName: type.type_name });
    try {
      await validateDeletion(type.type_id);
    } catch (error: any) {
      handleError(error, t('interactions.types.messages.error.validateDeleteFailed'));
    }
  };

  const handleDeleteType = async () => {
    setIsDeleteProcessing(true);
    try {
      const result = await deleteInteractionType(deleteDialog.typeId);
      if (isReturnedActionError(result)) {
        setError(getErrorMessage(result));
        return;
      }
      if (result.deleted) {
        toast.success(t('interactions.types.messages.success.deleted'));
        setError(null);
        fetchTypes();
        resetDeleteDialog();
        return;
      }
      await validateDeletion(deleteDialog.typeId);
    } catch (error: any) {
      console.error('Error deleting interaction type:', error);
      setError(error?.message || t('interactions.types.messages.error.deleteFailed'));
    } finally {
      setIsDeleteProcessing(false);
    }
  };

  // Import functionality
  const handleImport = async (checkConflicts: boolean) => {
    if (importing.current || selectedImportTypes.length === 0) return;
    importing.current = true;
    setIsImporting(true);
    let checking = checkConflicts;
    try {
      if (checking) {
        const conflicts = await checkImportConflicts('interaction_types', selectedImportTypes);
        setImportConflicts(conflicts);
        if (conflicts.length > 0) return;
        checking = false;
      }
      const result = await importReferenceData('interaction_types', selectedImportTypes, undefined, conflictResolutions);
      
      if (result.imported.length > 0) {
        toast.success(t('interactions.types.messages.success.imported', { count: result.imported.length }));
      }
      
      if (result.skipped.length > 0) {
        const skippedMessage = (result.skipped as any[]).map((s: any) => `${s.name}: ${s.reason}`).join(', ');
        toast(skippedMessage, { icon: 'ℹ️' });
      }
      
      setShowImportDialog(false);
      setSelectedImportTypes([]);
      setImportConflicts([]);
      setConflictResolutions({});
      await fetchTypes();
    } catch (error) {
      handleError(error, checking
        ? t('interactions.types.messages.error.checkConflicts')
        : t('interactions.types.messages.error.importFailed'));
    } finally {
      importing.current = false;
      setIsImporting(false);
    }
  };


  const tenantTypeColumns: ColumnDefinition<IInteractionType>[] = [
    {
      title: t('interactions.types.table.name'),
      dataIndex: 'type_name',
      kind: 'name',
      render: (value: string, record: IInteractionType) => (
        <div className="flex items-center space-x-2">
          <InteractionIcon icon={record.icon} typeName={record.type_name} />
          <span className="text-gray-700">{value}</span>
        </div>
      ),
    },
    {
      title: t('interactions.types.table.order'),
      dataIndex: 'display_order',
      kind: 'number',
      keep: 1,
      render: (value: number) => (
        <span className="text-gray-600">{value || 0}</span>
      ),
    },
    {
      title: t('interactions.types.table.actions'),
      dataIndex: 'type_id',
      kind: 'actions',
      keep: 'always',
      render: (_: any, record: IInteractionType) => (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              className="h-8 w-8 p-0"
              id={`interaction-type-actions-menu-${record.type_id}`}
              onClick={(e) => e.stopPropagation()}
            >
              <span className="sr-only">{t('interactions.openMenu')}</span>
              <MoreVertical className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              id={`edit-interaction-type-${record.type_id}`}
              onClick={(e) => {
                e.stopPropagation();
                startEditing(record);
              }}
            >
              {t('interactions.types.actions.edit')}
            </DropdownMenuItem>
            <DropdownMenuItem
              id={`delete-interaction-type-${record.type_id}`}
              className="text-destructive focus:text-destructive"
              onClick={(e) => {
                e.stopPropagation();
                openDeleteDialog(record);
              }}
            >
              {t('interactions.types.actions.delete')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ),
    },
  ];

  if (loading) {
    return (
      <div className="flex items-center justify-center py-8">
        <LoadingIndicator
          layout="stacked"
          text={t('interactions.types.loading')}
          spinnerProps={{ size: 'md' }}
        />
      </div>
    );
  }

  return (
    <>
      <SettingsSection title={t('interactions.types.title')} description={t('interactions.types.description')}>
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <DataTable
          id="interaction-types-table"
          data={interactionTypes}
          columns={tenantTypeColumns}
          pagination={true}
        />
        <SettingsRow>
          <CreateButton
            id='add-interaction-type-button'
            onClick={() => setShowAddDialog(true)}
            label={t('interactions.types.actions.addType')}
          />
          <Button 
            id="import-interaction-types-button" 
            variant="outline"
            onClick={async () => {
              try {
                const available = await getAvailableReferenceData('interaction_types');
                setAvailableReferenceTypes(available || []);
                setSelectedImportTypes([]);
                setShowImportDialog(true);
              } catch (error) {
                handleError(error, t('interactions.types.messages.error.fetchAvailable'));
              }
            }}
          >
            {t('interactions.types.actions.importStandard')}
          </Button>
        </SettingsRow>
      </SettingsSection>

      <DeleteEntityDialog
        id="delete-interaction-type-dialog"
        isOpen={deleteDialog.isOpen}
        onClose={resetDeleteDialog}
        onConfirmDelete={handleDeleteType}
        entityName={deleteDialog.typeName || 'interaction type'}
        validationResult={deleteValidation}
        isValidating={isDeleteValidating}
        isDeleting={isDeleteProcessing}
      />

      <QuickAddInteractionType
        isOpen={showAddDialog}
        onClose={() => setShowAddDialog(false)}
        onSuccess={() => {
          fetchTypes();
          setError(null);
        }}
      />

      <QuickAddInteractionType
        isOpen={!!editingType}
        onClose={() => setEditingType(null)}
        onSuccess={() => {
          fetchTypes();
          setError(null);
          setEditingType(null);
        }}
        editingType={editingType}
      />

      {/* Import Dialog */}
      <Dialog
        isOpen={showImportDialog && importConflicts.length === 0}
        onClose={() => {
          setShowImportDialog(false);
          setSelectedImportTypes([]);
        }}
        title={t('interactions.types.dialog.import.title')}
        footer={availableReferenceTypes.length > 0 && (
          <FormActions
            id="interaction-type-settings"
            form="interaction-type-settings-form"
            mode="create"
            cancelId="cancel-import-interaction-types"
            saveId="confirm-import-interaction-types"
            saveLabel={t('interactions.types.actions.importSelected')}
            onCancel={() => {
                setShowImportDialog(false);
                setSelectedImportTypes([]);
              }}
            isSaving={isImporting}
          />
        )}
      >
        <DialogContent>
          {availableReferenceTypes.length === 0 ? (
            <p className="text-muted-foreground">{t('interactions.types.dialog.import.empty')}</p>
          ) : (
            <Form id="interaction-type-settings-form" onSubmit={() => handleImport(true)}>
              <FormField
                label={t('interactions.types.title')}
                help={t('interactions.types.dialog.import.description')}
                required
                error={selectedImportTypes.length === 0
                  ? t('common:form.missing.selectItem', { defaultValue: 'Select at least one item.' })
                  : null}
              >
                <FormFieldBoundary>
                  <div className="border rounded-md">
                    {/* Table Header */}
                    <div className="flex items-center space-x-toolbar p-2 bg-muted/50 font-medium text-sm border-b">
                      <div className="w-8"></div> {/* Checkbox column */}
                      <div className="w-12"></div> {/* Icon column */}
                      <div className="flex-1">{t('interactions.types.table.name')}</div>
                      <div className="w-20 text-center">{t('interactions.types.table.order')}</div>
                    </div>
                    {/* Table Body */}
                    <div className="max-h-[300px] overflow-y-auto">
                      {availableReferenceTypes.map((type) => (
                        <label
                          key={type.type_id}
                          className="flex items-center space-x-toolbar p-2 hover:bg-muted/50 border-b last:border-b-0 cursor-pointer"
                        >
                          <div className="w-8">
                            <Checkbox
                              id={`import-type-${type.type_id}`}
                              checked={selectedImportTypes.includes(type.type_id)}
                              onChange={(e) => {
                                if ((e.target as HTMLInputElement).checked) {
                                  setSelectedImportTypes([...selectedImportTypes, type.type_id]);
                                } else {
                                  setSelectedImportTypes(selectedImportTypes.filter(id => id !== type.type_id));
                                }
                              }}
                            />
                          </div>
                          <div className="w-12 flex justify-center">
                            <InteractionIcon icon={type.icon} typeName={type.type_name} />
                          </div>
                          <div className="flex-1">{type.type_name}</div>
                          <div className="w-20 text-center text-gray-600">
                            {type.display_order || 0}
                          </div>
                        </label>
                      ))}
                    </div>
                  </div>
                </FormFieldBoundary>
              </FormField>
            </Form>
          )}
        </DialogContent>
      </Dialog>

      {/* Conflict Resolution Dialog */}
      <Dialog
        isOpen={importConflicts.length > 0}
        onClose={() => {
          setImportConflicts([]);
          setConflictResolutions({});
        }}
        title={t('interactions.types.dialog.conflicts.title')}
        footer={(
          <FormActions
            id="interaction-type-settings-2"
            form="interaction-type-settings-2-form"
            mode="create"
            cancelId="cancel-resolve-conflicts"
            isSaving={isImporting}
            saveId="confirm-import-with-resolutions"
            saveLabel={t('interactions.types.dialog.conflicts.resolve')}
            onCancel={() => {
                setImportConflicts([]);
                setConflictResolutions({});
              }}
          />
        )}
      >
        <DialogContent>
          <Form id="interaction-type-settings-2-form" onSubmit={() => handleImport(false)}>
            <p className="text-sm text-muted-foreground">
              {t('interactions.types.dialog.conflicts.description')}
            </p>
            <div className="space-y-block max-h-[400px] overflow-y-auto">
              {importConflicts.map((conflict) => {
                const itemId = conflict.referenceItem.type_id;
                const resolution = conflictResolutions[itemId] || { action: 'skip' };
                
                return (
                  <div key={itemId} className="border rounded-lg p-tile space-y-block">
                    <div>
                      <p className="font-medium">{conflict.referenceItem.type_name}</p>
                      <p className="text-sm text-muted-foreground">
                        {t('interactions.types.dialog.conflicts.summary', {
                          defaultValue: 'Conflict: {{reason}}',
                          reason: conflict.conflictType === 'name'
                            ? t('interactions.types.dialog.conflicts.nameConflict')
                            : t('interactions.types.dialog.conflicts.orderConflict', { order: conflict.referenceItem.display_order }),
                        })}
                      </p>
                    </div>
                    
                    <RadioGroup
                      name={`conflict-${itemId}`}
                      value={resolution.action}
                      onChange={(action) => setConflictResolutions({
                        ...conflictResolutions,
                        [itemId]: action === 'rename'
                          ? { action: 'rename', newName: conflict.referenceItem.type_name + ' (2)' }
                          : action === 'reorder'
                            ? { action: 'reorder', newOrder: conflict.suggestedOrder }
                            : { action: 'skip' },
                      })}
                      options={[
                        { value: 'skip', label: t('interactions.types.dialog.conflicts.skipItem') },
                        { value: 'rename', label: t('interactions.types.dialog.conflicts.importDifferentName') },
                        ...(conflict.conflictType === 'order' ? [{
                          value: 'reorder',
                          label: t('interactions.types.dialog.conflicts.importDifferentOrder', { order: conflict.suggestedOrder }),
                        }] : []),
                      ]}
                    />
                    {resolution.action === 'rename' && (
                      <FormField label={t('interactions.types.dialog.conflicts.importDifferentName')}>
                        <Input
                          value={resolution.newName || ''}
                          onChange={(e) => setConflictResolutions({
                            ...conflictResolutions,
                            [itemId]: { ...resolution, newName: e.target.value },
                          })}
                        />
                      </FormField>
                    )}
                  </div>
                );
              })}
            </div>
          </Form>
        </DialogContent>
      </Dialog>
    </>
  );
};

export default InteractionTypesSettings;
