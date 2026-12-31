'use client'


import React, { useState, useEffect } from 'react';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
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
    <div className="flex justify-end space-x-toolbar">
      <Button
        id="cancel-interaction-type"
        variant="outline"
        onClick={handleClose}
        disabled={isLoading}
      >
        {t('interactions.quickAdd.actions.cancel')}
      </Button>
      <Button
        id={editingType ? "update-interaction-type" : "create-interaction-type"}
        onClick={handleSubmit}
        disabled={isLoading}
        className={`bg-primary-500 text-white hover:bg-primary-600 ${!typeName.trim() ? 'opacity-50' : ''}`}
      >
        {isLoading
          ? (editingType ? t('interactions.quickAdd.actions.updating') : t('interactions.quickAdd.actions.creating'))
          : (editingType ? t('interactions.quickAdd.actions.update') : t('interactions.quickAdd.actions.create'))
        }
      </Button>
    </div>
  );

  return (
    <Dialog
      isOpen={isOpen}
      onClose={handleClose}
      title={editingType ? t('interactions.quickAdd.dialog.editTitle') : t('interactions.quickAdd.dialog.createTitle')}
      id={editingType ? "edit-interaction-type-dialog" : "add-interaction-type-dialog"}
      className="max-w-xl"
      footer={footer}
    >
      <div className="space-y-field">
        {/* Error Alert */}
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        {/* Type Name */}
        <div className="space-y-label">
          <Label htmlFor="type-name" className="text-sm font-medium">
            {t('interactions.quickAdd.fields.name.label')}
          </Label>
          <Input
            id="type-name"
            value={typeName}
            onChange={(e) => setTypeName(e.target.value)}
            placeholder={t('interactions.quickAdd.fields.name.placeholder')}
            className={`w-full ${hasAttemptedSubmit && !typeName.trim() ? 'border-destructive' : ''}`}
          />
        </div>

        {/* Display Order */}
        <div className="space-y-label">
          <Label htmlFor="display-order" className="text-sm font-medium">
            {t('interactions.quickAdd.fields.displayOrder.label')}
          </Label>
          <NumericInput
            id="display-order"
            className="w-full"
            maxDecimals={0}
            min={0}
            value={displayOrder}
            onChange={(value) => setDisplayOrder(value ?? 0)}
          />
        </div>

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

      </div>
    </Dialog>
  );
};
