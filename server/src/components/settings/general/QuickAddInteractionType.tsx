'use client'


import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import React, { useState, useEffect } from 'react';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { IconPicker, getIconComponent } from '@alga-psa/ui/components/IconPicker';
import { createInteractionType, updateInteractionType, getAllInteractionTypes } from '@alga-psa/clients/actions/interactionTypeActions';
import { IInteractionType } from '@alga-psa/types';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

const isReturnedActionError = (value: unknown): value is ActionMessageError | ActionPermissionError =>
  isActionMessageError(value) || isActionPermissionError(value);

interface QuickAddInteractionTypeProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: () => void;
  editingType?: IInteractionType | null;
}

export const QuickAddInteractionType: React.FC<QuickAddInteractionTypeProps> = ({
  isOpen,
  onClose,
  onSuccess,
  editingType
}) => {
  const { t } = useTranslation('msp/settings');
  const [typeName, setTypeName] = useState('');
  const [selectedIcon, setSelectedIcon] = useState<string>('');
  const [displayOrder, setDisplayOrder] = useState<number>(0);
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [hasAttemptedSubmit, setHasAttemptedSubmit] = useState(false);

  // Populate form when editing or get next order for new
  useEffect(() => {
    const loadData = async () => {
      if (editingType) {
        setTypeName(editingType.type_name);
        setSelectedIcon(editingType.icon || '');
        setDisplayOrder(editingType.display_order || 0);
      } else {
        setTypeName('');
        setSelectedIcon('');
        // Get next available order
        try {
          const types = await getAllInteractionTypes();
          if (isReturnedActionError(types)) {
            setError(getErrorMessage(types));
            setDisplayOrder(1);
            return;
          }
          const maxOrder = types.reduce((max, t) => Math.max(max, t.display_order || 0), 0);
          setDisplayOrder(maxOrder + 1);
        } catch (error) {
          console.error('Error getting max order:', error);
          setDisplayOrder(1);
        }
      }
    };
    loadData();
  }, [editingType]);

  const handleClose = () => {
    setTypeName('');
    setSelectedIcon('');
    setDisplayOrder(0);
    setError(null);
    setIsLoading(false);
    setHasAttemptedSubmit(false);
    onClose();
  };

  const handleSubmit = async () => {
    setHasAttemptedSubmit(true);
    if (!typeName.trim()) {
      setError(t('interactions.quickAdd.messages.error.nameRequired'));
      return;
    }

    setIsLoading(true);
    setError(null);

    try {
      const typeData = {
        type_name: typeName.trim(),
        icon: selectedIcon || undefined,
        display_order: displayOrder
      };

      if (editingType) {
        // Update existing type
        const result = await updateInteractionType(editingType.type_id, typeData);
        if (isReturnedActionError(result)) {
          setError(getErrorMessage(result));
          return;
        }
      } else {
        // Create new type
        const result = await createInteractionType(typeData);
        if (isReturnedActionError(result)) {
          setError(getErrorMessage(result));
          return;
        }
      }
      
      onSuccess();
      setHasAttemptedSubmit(false);
      handleClose();
    } catch (error) {
      console.error('Error saving interaction type:', error);
      setError(t('interactions.quickAdd.messages.error.saveFailed', { action: editingType ? 'update' : 'create' }));
    } finally {
      setIsLoading(false);
    }
  };

  const SelectedIconComponent = selectedIcon ? getIconComponent(selectedIcon) : null;

  const footer = (
    <FormActions
      id="quick-add-interaction-type"
      form="quick-add-interaction-type-form"
      mode={editingType ? 'edit' : 'create'}
      cancelId="cancel-interaction-type"
      saveId={editingType ? "update-interaction-type" : "create-interaction-type"}
      onCancel={handleClose}
      isSaving={isLoading}
    />
  );

  return (
    <Dialog
      isOpen={isOpen}
      onClose={handleClose}
      title={editingType ? t('interactions.quickAdd.dialog.editTitle') : t('interactions.quickAdd.dialog.createTitle')}
      id={editingType ? "edit-interaction-type-dialog" : "add-interaction-type-dialog"}
      footer={footer}
    >
      <Form id="quick-add-interaction-type-form" onSubmit={() => void (handleSubmit)()}>
        {/* Error Alert */}
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        {/* Type Name */}
        <FormField label={t('interactions.quickAdd.fields.name.label')}>
          <Input
            id="type-name"
            value={typeName}
            onChange={(e) => setTypeName(e.target.value)}
            placeholder={t('interactions.quickAdd.fields.name.placeholder')}
            className={`w-full ${hasAttemptedSubmit && !typeName.trim() ? 'border-destructive' : ''}`}
          />
        </FormField>

        {/* Display Order */}
        <FormField label={t('interactions.quickAdd.fields.displayOrder.label')}>
          <NumericInput
            id="display-order"
            className="w-full"
            maxDecimals={0}
            min={0}
            value={displayOrder}
            onChange={(value) => setDisplayOrder(value ?? 0)}
          />
        </FormField>

        {/* Icon Selection */}
        <div className="space-y-label">
          <Label className="text-sm font-medium">
            {t('interactions.quickAdd.fields.icon.label')}
          </Label>
          <IconPicker
            value={selectedIcon}
            onValueChange={setSelectedIcon}
            disabled={isLoading}
          />
        </div>

        {/* Preview */}
        <div className="bg-gray-50 border border-gray-200 rounded-lg p-tile">
          <h4 className="font-medium text-sm mb-head text-gray-700">{t('interactions.quickAdd.preview.title')}</h4>
          <div className="flex items-center gap-toolbar">
            {selectedIcon && SelectedIconComponent && (
              <SelectedIconComponent className="h-4 w-4 text-gray-600" />
            )}
            <span className="font-medium">
              {typeName || t('interactions.quickAdd.preview.empty')}
            </span>
          </div>
        </div>

      </Form>
    </Dialog>
  );
};
