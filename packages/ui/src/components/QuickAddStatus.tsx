'use client';

import React, { useState, useEffect } from 'react';
import { Dialog } from './Dialog';
import { Input } from './Input';
import { Button } from './Button';
import { Form } from './Form';
import { FormActions } from './FormActions';
import { FormField } from './FormField';
import { Checkbox } from './Checkbox';
import ColorPicker, { SOLID_COLORS } from './ColorPicker';
import { Circle } from 'lucide-react';
import type { ItemType, IStatus } from '@alga-psa/types';
import { toast } from 'react-hot-toast';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '../lib/errorHandling';
import { useTranslation } from 'react-i18next';

export interface QuickAddStatusProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onStatusCreated: (status: IStatus) => void;
  statusType: ItemType;
  createStatus: (args: {
    name: string;
    statusType: ItemType;
    isClosed: boolean;
    color: string;
  }) => Promise<IStatus | ActionMessageError | ActionPermissionError>;
  existingStatuses?: Array<{ name: string }>;
  /** Optional trigger element to open the dialog */
  trigger?: React.ReactNode;
  /** Whether to show the color picker (default: true) */
  showColorPicker?: boolean;
}

const isReturnedActionError = (value: unknown): value is ActionMessageError | ActionPermissionError =>
  isActionMessageError(value) || isActionPermissionError(value);

/**
 * Reusable component for quickly creating a new status.
 * Can be used in wizards, dialogs, and anywhere quick status creation is needed.
 */
export function QuickAddStatus({
  open,
  onOpenChange,
  onStatusCreated,
  statusType,
  createStatus,
  existingStatuses = [],
  trigger,
  showColorPicker = true,
}: QuickAddStatusProps) {
  const { t } = useTranslation(['features/projects', 'common']);
  const [statusName, setStatusName] = useState('');
  const [statusColor, setStatusColor] = useState(SOLID_COLORS[0]);
  const [isClosed, setIsClosed] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Reset form when dialog opens/closes
  useEffect(() => {
    if (open) {
      setStatusName('');
      // Pick a random color from the solid color palette
      const randomIndex = Math.floor(Math.random() * SOLID_COLORS.length);
      setStatusColor(SOLID_COLORS[randomIndex]);
      setIsClosed(false);
      setError(null);
    }
  }, [open]);

  const trimmedName = statusName.trim();
  const nameError = !trimmedName
    ? t('quickAddStatus.nameRequired', 'Status name is required')
    : existingStatuses.some(s => s.name.toLowerCase() === trimmedName.toLowerCase())
      ? t('quickAddStatus.duplicateName', 'A status with this name already exists')
      : null;

  const handleSubmit = async () => {
    if (isSubmitting) return;
    setIsSubmitting(true);
    setError(null);

    try {
      const newStatus = await createStatus({
        name: trimmedName,
        statusType,
        isClosed,
        color: statusColor,
      });
      if (isReturnedActionError(newStatus)) {
        setError(getErrorMessage(newStatus));
        return;
      }

      toast.success(t('quickAddStatus.createdSuccess', 'Status "{{name}}" created successfully', { name: trimmedName }));
      onStatusCreated(newStatus);
      onOpenChange(false);
    } catch (err) {
      const message = err instanceof Error ? err.message : t('quickAddStatus.createFailed', 'Failed to create status');
      setError(message);
      handleError(err, t('quickAddStatus.createFailed', 'Failed to create status'));
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <Dialog
      isOpen={open}
      onClose={() => onOpenChange(false)}
      title={t('settings.statuses.create_new', 'New status')}
      id="quick-add-status-dialog"
      footer={
        <FormActions
          id="quick-add-status"
          form="quick-add-status-form"
          saveId="quick-add-status-submit"
          mode="create"
          isSaving={isSubmitting}
          onCancel={() => onOpenChange(false)}
        />
      }
    >
      <Form id="quick-add-status-form" onSubmit={handleSubmit} error={error}>
        <FormField label={t('quickAddStatus.statusName', 'Status name')} required error={nameError}>
          <Input
            id="quick-add-status-name"
            value={statusName}
            onChange={(e) => {
              setStatusName(e.target.value);
              setError(null);
            }}
            placeholder={t('quickAddStatus.namePlaceholder', 'e.g., In progress, Review, Done')}
            autoFocus
            disabled={isSubmitting}
          />
        </FormField>
        {showColorPicker && (
          <FormField label={t('quickAddStatus.statusColor', 'Status color')}>
            <div className="flex items-center gap-toolbar">
              <ColorPicker
                currentBackgroundColor={statusColor}
                currentTextColor={null}
                onSave={(backgroundColor) => setStatusColor(backgroundColor || SOLID_COLORS[0])}
                showTextColor={false}
                previewType="circle"
                colorMode="solid"
                trigger={
                  <Button id="quick-add-status-color" type="button" variant="outline" disabled={isSubmitting}>
                    <Circle className="h-5 w-5" fill={statusColor} stroke={statusColor} />
                    {t('quickAddStatus.changeColor', 'Change color')}
                  </Button>
                }
              />
              <span className="text-xs text-muted-foreground">{statusColor}</span>
            </div>
          </FormField>
        )}
        <FormField
          layout="inline"
          label={t('quickAddStatus.markClosed', 'Mark as closed status')}
          help={t('quickAddStatus.markClosedDescription', 'Tasks with this status will be considered complete')}
        >
          <Checkbox
            id="quick-add-status-is-closed"
            checked={isClosed}
            onChange={(e) => setIsClosed(e.target.checked)}
            disabled={isSubmitting}
          />
        </FormField>
      </Form>
    </Dialog>
  );
}

export default QuickAddStatus;
