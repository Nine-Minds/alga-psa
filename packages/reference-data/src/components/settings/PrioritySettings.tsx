'use client';

import React, { useState, useEffect, useCallback } from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { MoreVertical, Palette } from "lucide-react";
import ColorPicker from '@alga-psa/ui/components/ColorPicker';
import { getAllPriorities, createPriority, deletePriority, updatePriority, validatePriorityDeletion, hasItilPriorityBoards } from '../../actions/priorityActions';
import { isPriorityActionError } from '../../actions/priorityActionErrors';
import { importReferenceData, getAvailableReferenceData, checkImportConflicts, type ImportConflict } from '../../actions/referenceDataActions';
import type { IPriority, IStandardPriority, DeletionValidationResult } from '@alga-psa/types';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { SettingsRow, SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import type { ColumnDefinition } from '@alga-psa/types';
import { toast } from 'react-hot-toast';
import { getErrorMessage, handleError } from '@alga-psa/ui/lib/errorHandling';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from '@alga-psa/ui/components/DropdownMenu';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Input } from '@alga-psa/ui/components/Input';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { Badge } from '@alga-psa/ui/components/Badge';
import { DeleteEntityDialog } from '@alga-psa/ui';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { invalidateReferenceList } from '@alga-psa/ui/lib/referenceData';
import type { ReferenceListKey } from '@alga-psa/ui/lib/referenceData';

// Priority edits feed the User Activities priority filter (either item type).
const PRIORITY_LISTS: ReferenceListKey[] = ['priorities:ticket', 'priorities:project_task'];

interface PrioritySettingsProps {
  onShowConflictDialog?: (conflicts: ImportConflict[], type: 'priorities' | 'statuses', resolutions: Record<string, any>) => void;
  initialPriorityType?: string | null;
}

// The dialog reads its fields from the form, so this one only has to hold what is being typed.
function PriorityOrderField({ initial }: { initial: number }): React.JSX.Element {
  const [value, setValue] = useState<number | undefined>(initial);
  return <NumericInput name="level" maxDecimals={0} min={1} max={100} required value={value} onChange={setValue} />;
}

const PrioritySettings = ({ onShowConflictDialog, initialPriorityType }: PrioritySettingsProps): React.JSX.Element => {
  const { t } = useTranslation('msp/settings');
  const [priorities, setPriorities] = useState<(IPriority | IStandardPriority)[]>([]);
  const [selectedPriorityType] = useState<'ticket' | 'project_task'>(() => {
    // Use initialPriorityType, default to 'ticket' if not provided
    const validTypes: ('ticket' | 'project_task')[] = ['ticket', 'project_task'];
    return validTypes.includes(initialPriorityType as 'ticket' | 'project_task')
      ? (initialPriorityType as 'ticket' | 'project_task')
      : 'ticket';
  });
  const [showPriorityDialog, setShowPriorityDialog] = useState(false);
  const [editingPriority, setEditingPriority] = useState<IPriority | null>(null);
  const [showImportDialog, setShowImportDialog] = useState(false);
  const [availableReferencePriorities, setAvailableReferencePriorities] = useState<IStandardPriority[]>([]);
  const [selectedImportPriorities, setSelectedImportPriorities] = useState<string[]>([]);
  const [priorityColor, setPriorityColor] = useState('#6B7280');
  // ITIL priorities stay protected only while a board still offers them.
  const [itilBoardExists, setItilBoardExists] = useState(true);

  // Delete dialog state
  const [priorityToDelete, setPriorityToDelete] = useState<IPriority | null>(null);
  const [deleteValidation, setDeleteValidation] = useState<DeletionValidationResult | null>(null);
  const [isDeleteValidating, setIsDeleteValidating] = useState(false);
  const [isDeleteProcessing, setIsDeleteProcessing] = useState(false);

  // Pagination state
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);

  // Handle page size change - reset to page 1
  const handlePageSizeChange = (newPageSize: number) => {
    setPageSize(newPageSize);
    setCurrentPage(1);
  };

  useEffect(() => {
    const fetchPriorities = async (): Promise<void> => {
      try {
        const fetchedPriorities = await getAllPriorities();
        setPriorities(fetchedPriorities);
      } catch (error) {
        console.error('Error fetching priorities:', error);
      }
    };

    fetchPriorities();
  }, []);

  useEffect(() => {
    const fetchItilBoardUsage = async (): Promise<void> => {
      try {
        setItilBoardExists(await hasItilPriorityBoards());
      } catch (error) {
        console.error('Error checking ITIL board usage:', error);
      }
    };

    fetchItilBoardUsage();
  }, []);

  const updatePriorityItem = async (updatedPriority: IPriority): Promise<void> => {
    try {
      const result = await updatePriority(updatedPriority.priority_id, {
        priority_name: updatedPriority.priority_name,
        order_number: updatedPriority.order_number,
        color: updatedPriority.color,
        item_type: updatedPriority.item_type,
      });
      if (isPriorityActionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      invalidateReferenceList(PRIORITY_LISTS);
      setPriorities(priorities.map((priority) =>
        'tenant' in priority && priority.priority_id === updatedPriority.priority_id ? updatedPriority : priority
      ));
    } catch (error) {
      console.error('Error updating priority:', error);
    }
  };

  const resetDeleteState = () => {
    setPriorityToDelete(null);
    setDeleteValidation(null);
    setIsDeleteValidating(false);
    setIsDeleteProcessing(false);
  };

  const runDeleteValidation = useCallback(async (priorityId: string) => {
    setIsDeleteValidating(true);
    try {
      const result = await validatePriorityDeletion(priorityId);
      setDeleteValidation(result);
    } catch (error) {
      console.error('Error validating priority deletion:', error);
      setDeleteValidation({
        canDelete: false,
        code: 'VALIDATION_FAILED',
        message: t('ticketing.priorities.messages.error.deleteValidationFailed'),
        dependencies: [],
        alternatives: []
      });
    } finally {
      setIsDeleteValidating(false);
    }
  }, [t]);

  const handleDeletePriorityRequest = (priorityId: string): void => {
    const priority = priorities.find(p => p.priority_id === priorityId);
    if (priority && 'tenant' in priority) {
      setPriorityToDelete(priority as IPriority);
      void runDeleteValidation(priorityId);
    }
  };

  const confirmDeletePriority = async (): Promise<void> => {
    if (!priorityToDelete) return;

    try {
      setIsDeleteProcessing(true);
      const result = await deletePriority(priorityToDelete.priority_id);
      if (!result.success) {
        setDeleteValidation(result);
        return;
      }

      invalidateReferenceList(PRIORITY_LISTS);
      setPriorities(priorities.filter(p => p.priority_id !== priorityToDelete.priority_id));
      toast.success(t('ticketing.priorities.messages.success.deleted'));
      resetDeleteState();
    } catch (error) {
      console.error('Error deleting priority:', error);
      setDeleteValidation({
        canDelete: false,
        code: 'VALIDATION_FAILED',
        message: t('ticketing.priorities.messages.error.deleteFailed'),
        dependencies: [],
        alternatives: []
      });
    } finally {
      setIsDeleteProcessing(false);
    }
  };

  const handleImportPriorities = async () => {
    const available = await getAvailableReferenceData('priorities', { item_type: selectedPriorityType });
    setAvailableReferencePriorities(available);
    setSelectedImportPriorities([]);
    setShowImportDialog(true);
  };

  const handleImportSelected = async () => {
    try {
      // Check for conflicts first
      const conflicts = await checkImportConflicts(
        'priorities',
        selectedImportPriorities,
        { item_type: selectedPriorityType }
      );

      if (conflicts.length > 0 && onShowConflictDialog) {
        // Use parent's conflict dialog if provided
        onShowConflictDialog(conflicts, 'priorities', {});
        setShowImportDialog(false);
      } else if (conflicts.length === 0) {
        // No conflicts, proceed with import
        const result = await importReferenceData(
          'priorities',
          selectedImportPriorities,
          { item_type: selectedPriorityType }
        );

        if (result.imported.length > 0) {
          toast.success(t('ticketing.priorities.messages.success.imported', { count: result.imported.length }));
          // Refresh priorities list
          const updatedPriorities = await getAllPriorities();
          setPriorities(updatedPriorities);
        }

        if (result.skipped.length > 0) {
          toast.error(t('ticketing.priorities.messages.success.skipped', { count: result.skipped.length }));
        }

        setShowImportDialog(false);
        setSelectedImportPriorities([]);
      }
    } catch (error) {
      handleError(error, t('ticketing.priorities.messages.error.importFailed'));
    }
  };

  const hasItilPriorities = priorities.some(p =>
    'is_from_itil_standard' in p && p.is_from_itil_standard && p.item_type === selectedPriorityType
  );
  const priorityRule = !hasItilPriorities
    ? t('ticketing.priorities.alert.nonItilNote')
    : itilBoardExists
      ? t('ticketing.priorities.alert.itilNote')
      : t('ticketing.priorities.alert.itilRemovableNote', 'ITIL standard priorities cannot be edited, but can be deleted now that no board uses ITIL priorities.');

  const priorityColumns: ColumnDefinition<IPriority | IStandardPriority>[] = [
    {
      title: t('ticketing.priorities.table.name'),
      dataIndex: 'priority_name',
      kind: 'name',
      render: (value, record) => (
        <div className="flex items-center gap-toolbar">
          <div
            className="w-4 h-4 rounded-full"
            style={{ backgroundColor: record.color }}
          />
          <span>{value}</span>
          {'is_from_itil_standard' in record && record.is_from_itil_standard && (
            <Badge className="ml-toolbar bg-blue-500/15 text-blue-600 border-transparent">ITIL</Badge>
          )}
          {'tenant' in record ? null : (
            !('is_from_itil_standard' in record && record.is_from_itil_standard) && <span className="text-xs text-gray-500 italic">{t('ticketing.priorities.table.standardTag')}</span>
          )}
        </div>
      ),
    },
    {
      title: t('ticketing.priorities.table.type'),
      dataIndex: 'item_type',
      kind: 'text',
      keep: 1,
      render: (value) => (
        <span className="capitalize">{value === 'project_task' ? t('ticketing.priorities.itemTypes.projectTask') : t('ticketing.priorities.itemTypes.ticket')}</span>
      ),
    },
    {
      title: t('ticketing.priorities.table.color'),
      dataIndex: 'color',
      kind: 'status',
      keep: 2,
      render: (value) => (
        <div className="flex items-center gap-toolbar">
          <div
            className="w-6 h-6 rounded border border-gray-300"
            style={{ backgroundColor: value }}
          />
          <span className="text-xs text-gray-500">{value}</span>
        </div>
      ),
    },
    {
      title: t('ticketing.priorities.table.order'),
      dataIndex: 'order_number',
      kind: 'number',
      keep: 3,
      render: (value) => value,
    },
  ];

  return (
    <>
      <SettingsSection
        title={selectedPriorityType === 'project_task' ? t('ticketing.priorities.title.projectTask') : t('ticketing.priorities.title.ticket')}
        description={`${t('ticketing.priorities.alert.description')} ${priorityRule}`}
      >
        <DataTable
          id="priorities-table"
          data={priorities
            .filter(p => p.item_type === selectedPriorityType)
            .sort((a, b) => (a.order_number || 0) - (b.order_number || 0))
          }
          columns={[...priorityColumns, {
            title: t('ticketing.priorities.table.actions'),
            dataIndex: 'action',
            kind: 'actions',
            render: (_, item) => {
              const isItilPriority = 'is_from_itil_standard' in item && Boolean(item.is_from_itil_standard);

              // ITIL imported priorities are never editable, and stay fully
              // protected only while a board still offers ITIL priorities.
              if (isItilPriority && itilBoardExists) {
                return (
                  <span className="text-xs text-gray-400">{t('ticketing.priorities.table.itilProtected')}</span>
                );
              }

              return (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      id={`priority-actions-menu-${item.priority_id}`}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <span className="sr-only">{t('ticketing.priorities.actions.openMenu')}</span>
                      <MoreVertical className="h-4 w-4" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    {!isItilPriority && (
                      <DropdownMenuItem
                        id={`edit-priority-${item.priority_id}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          setEditingPriority(item as IPriority);
                          setPriorityColor(item.color || '#6B7280');
                          setShowPriorityDialog(true);
                        }}
                      >
                        {t('ticketing.priorities.actions.edit')}
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuItem
                      id={`delete-priority-${item.priority_id}`}
                      className="text-red-600 focus:text-red-600"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleDeletePriorityRequest(item.priority_id);
                      }}
                    >
                      {t('ticketing.priorities.actions.delete')}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              );
            },
          }]}
          pagination={true}
          currentPage={currentPage}
          onPageChange={setCurrentPage}
          pageSize={pageSize}
          onItemsPerPageChange={handlePageSizeChange}
        />

        <SettingsRow>
          <CreateButton
            id='add-priority-button'
            onClick={() => {
              setEditingPriority(null);
              setPriorityColor('#6B7280');
              setShowPriorityDialog(true);
            }}
            label={t('ticketing.priorities.actions.addPriority')}
          />
          <Button
            id='import-priorities-button'
            onClick={handleImportPriorities}
            variant="outline"
          >
            {t('ticketing.priorities.actions.importStandard')}
          </Button>
        </SettingsRow>
      </SettingsSection>

      {/* Priority Add/Edit Dialog */}
      <Dialog
        isOpen={showPriorityDialog}
        onClose={() => setShowPriorityDialog(false)}
        title={editingPriority ? t('ticketing.priorities.dialog.editTitle') : t('ticketing.priorities.dialog.addTitle')}
        className="max-w-lg max-w-[90vw]"
        id="priority-dialog"
        footer={
          <div className="flex justify-end space-x-toolbar">
            <Button
              id="cancel-priority-dialog"
              type="button"
              variant="outline"
              onClick={() => {
                setShowPriorityDialog(false);
                setEditingPriority(null);
                setPriorityColor('#6B7280');
              }}
            >
              {t('ticketing.priorities.actions.cancel')}
            </Button>
            <Button
              id="submit-priority-dialog"
              type="button"
              variant="default"
              onClick={() => (document.getElementById('priority-dialog-form') as HTMLFormElement | null)?.requestSubmit()}
            >
              {editingPriority ? t('ticketing.priorities.dialog.submitUpdate') : t('ticketing.priorities.dialog.submitAdd')}
            </Button>
          </div>
        }
      >
        <DialogContent>
          <form id="priority-dialog-form" onSubmit={async (e) => {
            e.preventDefault();
            const formData = new FormData(e.currentTarget);
            const name = formData.get('name') as string;
            const level = parseInt(formData.get('level') as string);

            try {
              // Check if order number is already taken
              const existingWithOrder = priorities.find(p =>
                'item_type' in p &&
                p.item_type === selectedPriorityType &&
                p.order_number === level &&
                p.priority_id !== editingPriority?.priority_id
              );

              if (existingWithOrder) {
                toast.error(t('ticketing.priorities.messages.error.orderTaken', { order: level, name: existingWithOrder.priority_name }));
                return;
              }

              if (editingPriority) {
                await updatePriorityItem({
                  ...editingPriority,
                  priority_name: name,
                  order_number: level,
                  color: priorityColor
                });
              } else {
                const createdPriority = await createPriority({
                  priority_name: name,
                  order_number: level,
                  color: priorityColor,
                  item_type: selectedPriorityType
                });
                if (isPriorityActionError(createdPriority)) {
                  toast.error(getErrorMessage(createdPriority));
                  return;
                }
                invalidateReferenceList(PRIORITY_LISTS);
              }

              // Refresh priorities list
              const updatedPriorities = await getAllPriorities();
              setPriorities(updatedPriorities);

              setShowPriorityDialog(false);
              setEditingPriority(null);
              setPriorityColor('#6B7280');
            } catch (error) {
              if (error instanceof Error && error.message.includes('unique constraint')) {
                handleError(error, t('ticketing.priorities.messages.error.uniqueConstraint'));
              } else {
                handleError(error, t('ticketing.priorities.messages.error.saveFailed'));
              }
            }
          }}>
            <div className="space-y-field">
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-label">
                  {t('ticketing.priorities.fields.priorityName.label')}
                </label>
                <Input
                  name="name"
                  defaultValue={editingPriority?.priority_name || ''}
                  required
                  placeholder={t('ticketing.priorities.fields.priorityName.placeholder')}
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 mb-label">
                  {t('ticketing.priorities.fields.orderNumber.label')}
                </label>
                <PriorityOrderField
                  initial={editingPriority?.order_number || (() => {
                    // Suggest next available order number
                    const prioritiesOfType = priorities.filter(p =>
                      'item_type' in p && p.item_type === selectedPriorityType
                    );
                    const maxOrder = Math.max(...prioritiesOfType.map(p => p.order_number || 0), 0);
                    return Math.min(maxOrder + 1, 100);
                  })()}
                />
                <p className="text-xs text-gray-500 mt-help">
                  {t('ticketing.priorities.fields.orderNumber.help')}
                </p>
                <p className="text-xs text-gray-500 mt-fact">
                  {(() => {
                    const prioritiesOfType = priorities.filter(p =>
                      'item_type' in p && p.item_type === selectedPriorityType
                    );
                    const usedOrders = prioritiesOfType
                      .filter(p => p.priority_id !== editingPriority?.priority_id)
                      .map(p => p.order_number)
                      .filter(n => n !== null && n !== undefined)
                      .sort((a, b) => a - b);
                    if (usedOrders.length > 0) {
                      return t('ticketing.priorities.fields.orderNumber.used', { numbers: usedOrders.join(', ') });
                    }
                    return t('ticketing.priorities.fields.orderNumber.noneUsed');
                  })()}
                </p>
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 mb-label">
                  {t('ticketing.priorities.fields.color.label')}
                </label>
                <div className="flex items-center gap-toolbar">
                  <div
                    className="w-control-lg h-control-lg rounded border border-gray-300"
                    style={{ backgroundColor: priorityColor }}
                  />
                  <ColorPicker
                    currentBackgroundColor={priorityColor}
                    currentTextColor="#FFFFFF"
                    onSave={(backgroundColor) => {
                      if (backgroundColor) {
                        setPriorityColor(backgroundColor);
                      }
                    }}
                    showTextColor={false}
                    previewType="circle"
                    colorMode="tag"
                    trigger={
                      <Button
                        id="priority-color-picker-btn"
                        type="button"
                        variant="outline"
                        size="sm"
                        className="flex items-center">
                        <Palette className="h-4 w-4" />
                        <span>{t('ticketing.priorities.fields.color.chooseButton')}</span>
                      </Button>
                    }
                  />
                  <span className="text-sm text-gray-600">{priorityColor}</span>
                </div>
              </div>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Import Priorities Dialog */}
      <Dialog
        isOpen={showImportDialog}
        onClose={() => setShowImportDialog(false)}
        title={t('ticketing.priorities.import.title')}
        className="max-w-lg"
        id="import-priorities-dialog"
        footer={
          <div className="flex justify-end space-x-toolbar">
            <Button
              id="cancel-import-dialog"
              variant="outline"
              onClick={() => {
                setShowImportDialog(false);
                setSelectedImportPriorities([]);
              }}
            >
              {t('ticketing.priorities.actions.cancel')}
            </Button>
            <Button
              id="import-selected-priorities"
              variant="default"
              disabled={selectedImportPriorities.length === 0}
              onClick={handleImportSelected}
            >
              {t('ticketing.priorities.import.submit', { count: selectedImportPriorities.length })}
            </Button>
          </div>
        }
      >
        <DialogContent>
          {availableReferencePriorities.length === 0 ? (
            <div className="text-center py-empty">
              <p className="text-gray-500">{selectedPriorityType === 'ticket' ? t('ticketing.priorities.import.allImportedTicket') : t('ticketing.priorities.import.allImportedProjectTask')}</p>
            </div>
          ) : (
            <div>
              <p className="text-sm text-gray-600 mb-block">
                {t('ticketing.priorities.import.instructions')}
              </p>

              <div className="border rounded-md">
                {/* Table Header */}
                <div className="flex items-center space-x-toolbar p-inset bg-muted/50 font-medium text-sm border-b">
                  <div className="w-8">
                    <Checkbox
                      id="select-all-priorities"
                      checked={availableReferencePriorities.length > 0 && selectedImportPriorities.length === availableReferencePriorities.length}
                      onChange={(e) => {
                        if ((e.target as HTMLInputElement).checked) {
                          setSelectedImportPriorities(availableReferencePriorities.map(p => p.priority_id));
                        } else {
                          setSelectedImportPriorities([]);
                        }
                      }}
                    />
                  </div>
                  <div className="w-12"></div> {/* Color column */}
                  <div className="flex-1">{t('ticketing.priorities.table.name')}</div>
                  <div className="w-16 text-center">{t('ticketing.priorities.table.order')}</div>
                </div>
                {/* Table Body */}
                <div className="max-h-96 overflow-y-auto">
                  {availableReferencePriorities.map((priority) => (
                    <label
                      key={priority.priority_id}
                      className="flex items-center space-x-toolbar p-inset hover:bg-muted/50 border-b last:border-b-0 cursor-pointer"
                    >
                      <div className="w-8">
                        <Checkbox
                          id={`import-priority-${priority.priority_id}`}
                          checked={selectedImportPriorities.includes(priority.priority_id)}
                          onChange={(e) => {
                            if ((e.target as HTMLInputElement).checked) {
                              setSelectedImportPriorities([...selectedImportPriorities, priority.priority_id]);
                            } else {
                              setSelectedImportPriorities(selectedImportPriorities.filter(id => id !== priority.priority_id));
                            }
                          }}
                        />
                      </div>
                      <div className="w-12 flex justify-center">
                        <div
                          className="w-4 h-4 rounded"
                          style={{ backgroundColor: priority.color }}
                        />
                      </div>
                      <div className="flex-1 font-medium">{priority.priority_name}</div>
                      <div className="w-16 text-center text-sm text-muted-foreground">
                        {priority.order_number}
                      </div>
                    </label>
                  ))}
                </div>
              </div>

            </div>
          )}
        </DialogContent>
      </Dialog>

      <DeleteEntityDialog
        id="delete-priority-dialog"
        isOpen={Boolean(priorityToDelete)}
        onClose={resetDeleteState}
        onConfirmDelete={confirmDeletePriority}
        entityName={priorityToDelete?.priority_name || t('ticketing.priorities.entity.fallback')}
        validationResult={deleteValidation}
        isValidating={isDeleteValidating}
        isDeleting={isDeleteProcessing}
      />
    </>
  );
};

export default PrioritySettings;
