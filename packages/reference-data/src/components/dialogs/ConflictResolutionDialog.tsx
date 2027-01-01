'use client';

import { FormField } from '@alga-psa/ui/components/FormField';
import { RadioGroup } from '@alga-psa/ui/components/RadioGroup';
import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import React from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Input } from '@alga-psa/ui/components/Input';
import type { ImportConflict } from '@alga-psa/reference-data/actions';
import { AlertCircle } from 'lucide-react';

interface ConflictResolutionDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  conflicts: ImportConflict[];
  resolutions: Record<string, { 
    action: 'skip' | 'rename' | 'reorder', 
    newName?: string, 
    newOrder?: number 
  }>;
  onResolutionChange: (itemId: string, resolution: { 
    action: 'skip' | 'rename' | 'reorder', 
    newName?: string, 
    newOrder?: number 
  }) => void;
  onResolve: () => void;
  onCancel: () => void;
}

export const ConflictResolutionDialog: React.FC<ConflictResolutionDialogProps> = ({
  open,
  onOpenChange,
  conflicts,
  resolutions,
  onResolutionChange,
  onResolve,
  onCancel
}) => {
  const [resolving, setResolving] = React.useState(false);
  const { t } = useTranslation('common');

  const handleActionChange = (index: number, action: 'skip' | 'rename' | 'reorder') => {
    const conflict = conflicts[index];
    if (!conflict) return;
    
    const itemId = conflict.referenceItem?.standard_status_id || conflict.referenceItem?.name || `conflict_${index}`;
    const itemName = conflict.referenceItem?.name || t('common.unknown', 'Unknown');
    const existingOrder = conflict.existingItem?.order_number || conflict.existingItem?.display_order || 0;

    const resolution: any = { action };
    
    if (action === 'rename') {
      resolution.newName = resolutions[itemId]?.newName || `${itemName}_imported`;
    } else if (action === 'reorder') {
      resolution.newOrder = resolutions[itemId]?.newOrder || existingOrder + 1;
    }
    
    onResolutionChange(itemId, resolution);
  };

  const handleNameChange = (index: number, newName: string) => {
    const conflict = conflicts[index];
    const itemId = conflict.referenceItem?.standard_status_id || conflict.referenceItem?.name || `conflict_${index}`;
    const currentResolution = resolutions[itemId] || { action: 'rename' };
    onResolutionChange(itemId, {
      ...currentResolution,
      action: 'rename',
      newName
    });
  };

  const handleOrderChange = (index: number, newOrder: number) => {
    const conflict = conflicts[index];
    const itemId = conflict.referenceItem?.standard_status_id || conflict.referenceItem?.name || `conflict_${index}`;
    const currentResolution = resolutions[itemId] || { action: 'reorder' };
    onResolutionChange(itemId, {
      ...currentResolution,
      action: 'reorder',
      newOrder
    });
  };

  const footer = (
    <FormActions
      id="conflict-resolution-dialog"
      isSaving={resolving}
      form="conflict-resolution-dialog-form"
      mode="create"
      cancelId="cancel-conflict-button"
      saveId="apply-resolutions-button"
      saveLabel={t('importConflicts.apply', 'Apply resolutions')}
      onCancel={onCancel}
    />
  );

  return (
    <Dialog
      isOpen={open}
      onClose={() => onOpenChange(false)}
      title={t('importConflicts.title', 'Resolve import conflicts')}
      id="conflict-resolution-dialog"
      footer={footer}
    >
      <DialogContent>
        <Form id="conflict-resolution-dialog-form" onSubmit={async () => {
          if (resolving) return;
          setResolving(true);
          try {
            await onResolve();
          } finally {
            setResolving(false);
          }
        }}>
        <div className="flex flex-col h-full">
          <div className="pb-field border-b">
            <div className="flex items-center gap-toolbar">
              <AlertCircle className="h-5 w-5 text-yellow-500" />
              <p className="text-sm text-gray-500">
                {t('importConflicts.description', 'Some items already exist. Choose how to handle each conflict.')}
              </p>
            </div>
          </div>
          
          <div className="flex-1 overflow-y-auto">
            <div className="space-y-block">
              {conflicts.map((conflict, index) => {
                const itemId = conflict.referenceItem?.standard_status_id || conflict.referenceItem?.name || `conflict_${index}`;
                const itemName = conflict.referenceItem?.name || t('common.unknown', 'Unknown');
                const existingOrder = conflict.existingItem?.order_number || conflict.existingItem?.display_order || 0;
                const resolution = resolutions[itemId] || { action: 'skip' };
                
                return (
                  <div key={itemId} className="border rounded-lg p-tile">
                    <div className="mb-block">
                      <h3 className="font-medium text-sm">
                        {itemName}
                      </h3>
                      <p className="text-xs text-gray-500 mt-title">
                        {conflict.conflictType === 'name'
                          ? t('importConflicts.reason.name', 'Conflict: this name already exists')
                          : conflict.conflictType === 'order'
                            ? t('importConflicts.reason.order', 'Conflict: order {{order}} is already taken', { order: existingOrder })
                            : t('importConflicts.reason.item', 'Conflict: this item already exists')}
                      </p>
                    </div>
                    
                    <div className="space-y-field">
                      <RadioGroup
                        name={`conflict-${itemId}`}
                        value={resolution?.action}
                        onChange={(value) => {
                          if (value === 'skip' || value === 'rename' || value === 'reorder') handleActionChange(index, value);
                        }}
                        options={[
                          { value: 'skip', label: t('importConflicts.skip', 'Skip this item') },
                          ...(conflict.conflictType === 'name' ? [{ value: 'rename', label: t('importConflicts.rename', 'Import with a different name') }] : []),
                          ...(conflict.conflictType === 'order' ? [{ value: 'reorder', label: t('importConflicts.reorder', 'Import with a different order') }] : []),
                        ]}
                      />
                      
                      {conflict.conflictType === 'name' && (
                        <div className="space-y-2">

                          {resolution.action === 'rename' && (
                            <div className="ml-6">
                              <FormField label={t('common:form.label.name', 'Name')}>
                                <Input
                                  value={resolution.newName || `${itemName}_imported`}
                                  onChange={(e) => handleNameChange(index, e.target.value)}
                                  placeholder={t('importConflicts.newNamePlaceholder', 'Enter new name')}
                                  className="max-w-xs"
                                />
                              </FormField>
                            </div>
                          )}
                        </div>
                      )}
                      
                      {conflict.conflictType === 'order' && (
                        <div className="space-y-2">

                          {resolution.action === 'reorder' && (
                            <div className="ml-6">
                              <NumericInput
                                className="max-w-xs"
                                maxDecimals={0}
                                value={resolution.newOrder || existingOrder + 1}
                                onChange={(value) => handleOrderChange(index, value ?? existingOrder + 1)}
                              />
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
        </Form>
      </DialogContent>
    </Dialog>
  );
};
