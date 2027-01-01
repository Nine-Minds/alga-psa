'use client';

import { FormActions } from '@alga-psa/ui/components/FormActions';
import { Form } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import React, { useState, useEffect } from 'react';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Input } from '@alga-psa/ui/components/Input';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import type { IStatus, ItemType } from '@alga-psa/types';
import { createStatus, isStatusActionError, statusActionErrorMessage, updateStatus } from '@alga-psa/reference-data/actions';
import { toast } from 'react-hot-toast';
import { handleError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { invalidateReferenceList } from '@alga-psa/ui/lib/referenceData';

interface StatusDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  editingStatus: IStatus | null;
  selectedStatusType: ItemType;
  userId: string;
  onSuccess: () => void;
  existingStatuses: IStatus[];
}

export const StatusDialog: React.FC<StatusDialogProps> = ({
  open,
  onOpenChange,
  editingStatus,
  selectedStatusType,
  userId,
  onSuccess,
  existingStatuses
}) => {
  const [statusName, setStatusName] = useState('');
  const [statusOrder, setStatusOrder] = useState<number | undefined>();
  const [isClosed, setIsClosed] = useState(false);
  const [isDefault, setIsDefault] = useState(false);
  const { t } = useTranslation('common');

  // Types whose "new record" flow picks a status automatically and therefore needs one
  // marked as the default. A closed status can never be that default.
  const supportsDefault = selectedStatusType === 'ticket' || selectedStatusType === 'interaction';
  // Legacy seeds left some tenants with a closed default; editing such a status must not
  // silently clear the tenant's default, so its flag is preserved as-is.
  const isClosedDefault = !!editingStatus?.is_closed && !!editingStatus?.is_default;

  useEffect(() => {
    if (editingStatus) {
      setStatusName(editingStatus.name);
      setStatusOrder(editingStatus.order_number || undefined);
      setIsClosed(editingStatus.is_closed || false);
      setIsDefault(editingStatus.is_default || false);
    } else {
      setStatusName('');
      // Suggest next available order number for new status
      const statusesOfType = existingStatuses.filter(s => s.status_type === selectedStatusType);
      const maxOrder = Math.max(...statusesOfType.map(s => s.order_number || 0), 0);
      setStatusOrder(Math.min(maxOrder + 1, 100));
      setIsClosed(false);
      setIsDefault(false);
    }
  }, [editingStatus, existingStatuses, selectedStatusType, open]);

  const [saving, setSaving] = useState(false);
  const existingWithOrder = existingStatuses.find(s =>
    s.status_type === selectedStatusType &&
    s.order_number === statusOrder &&
    s.status_id !== editingStatus?.status_id
  );
  const orderError = statusOrder === undefined
    ? t('form.missing.enterDisplayOrder')
    : existingWithOrder
      ? t(
          'statusDialog.orderTaken',
          'Order number {{order}} is already taken by "{{name}}". Please choose a different order number.',
          { order: statusOrder, name: existingWithOrder.name },
        )
      : null;

  const handleSubmit = async () => {
    if (saving) return;
    setSaving(true);
    try {
      if (editingStatus) {
        const updatedStatus = await updateStatus(editingStatus.status_id, {
          ...editingStatus,
          name: statusName,
          order_number: statusOrder,
          is_closed: isClosed,
          is_default: isDefault
        });
        if (isStatusActionError(updatedStatus)) {
          toast.error(statusActionErrorMessage(updatedStatus));
          return;
        }
        toast.success(t('statusDialog.updated', 'Status updated successfully'));
      } else {
        const newStatus: Omit<IStatus, 'status_id'> = {
          name: statusName,
          status_type: selectedStatusType,
          is_closed: isClosed,
          is_default: supportsDefault ? isDefault : false,
          order_number: statusOrder,
          created_by: userId
        };
        const createdStatus = await createStatus(newStatus);
        if (isStatusActionError(createdStatus)) {
          toast.error(statusActionErrorMessage(createdStatus));
          return;
        }
        toast.success(t('statusDialog.created', 'Status created successfully'));
      }
      
      // Status names feed the activities ticket-status filter and the project status trees.
      invalidateReferenceList(['ticketStatuses', 'projectsWithPhases']);
      onSuccess();
      onOpenChange(false);
      setStatusName('');
      setStatusOrder(undefined);
      setIsClosed(false);
      setIsDefault(false);
    } catch (error) {
      if (error instanceof Error && error.message.includes('unique_tenant_type_order')) {
        handleError(error, t('statusDialog.orderInUse', 'This order number is already in use. Please choose a different order number.'));
      } else {
        handleError(
          error,
          editingStatus
            ? t('statusDialog.updateFailed', 'Failed to update status')
            : t('statusDialog.createFailed', 'Failed to create status'),
        );
      }
    } finally {
      setSaving(false);
    }
  };

  const footer = (
    <FormActions
      id="status-dialog"
      form="status-dialog-form"
      mode={editingStatus ? 'edit' : 'create'}
      cancelId="cancel-status-button"
      saveId="save-status-button"
      isSaving={saving}
      onCancel={() => {
          onOpenChange(false);
          setStatusName('');
          setStatusOrder(undefined);
          setIsClosed(false);
          setIsDefault(false);
        }}
    />
  );

  return (
    <Dialog
      isOpen={open}
      onClose={() => onOpenChange(false)}
      title={editingStatus ? t('statusDialog.editTitle', 'Edit status') : t('statusDialog.addTitle', 'New status')}
      id="status-dialog"
      footer={footer}
    >
      <DialogContent>
        <Form id="status-dialog-form" onSubmit={handleSubmit}>
          <div className="space-y-field">
            <FormField label={t('statusDialog.nameLabel', 'Status name')} required error={statusName.trim() ? null : t('statusDialog.nameRequired', 'Status name is required')}>
              <Input
                id="status-name"
                value={statusName}
                onChange={(e) => setStatusName(e.target.value)}
                placeholder={t('statusDialog.namePlaceholder', 'e.g., In progress')}
              />
            </FormField>
            
            <FormField label={t('statusDialog.orderLabel', 'Order number (1-100, lower numbers appear first)')} required help={(() => {
                  const statusesOfType = existingStatuses.filter(s => s.status_type === selectedStatusType);
                  const usedOrders = statusesOfType
                    .filter(s => s.status_id !== editingStatus?.status_id)
                    .map(s => s.order_number)
                    .filter((n): n is number => n !== null && n !== undefined)
                    .sort((a, b) => a - b);
                  if (usedOrders.length > 0) {
                    return t('statusDialog.usedOrders', 'Used order numbers: {{orders}}', {
                      orders: usedOrders.join(', '),
                    });
                  }
                  return t('statusDialog.noUsedOrders', 'No order numbers used yet');
                })()} error={orderError}>
              <NumericInput
                id="status-order"
                maxDecimals={0}
                min={1}
                max={100}
                value={statusOrder}
                onChange={setStatusOrder}
              />
            </FormField>
            
            <div className="space-y-field">
              <FormField layout="inline" label={t('statusDialog.markClosed', 'Mark as closed status')}>
                <Checkbox
                id="status-is-closed"
                checked={isClosed}
                onChange={(e) => {
                  const checked = (e.target as HTMLInputElement).checked;
                  setIsClosed(checked);
                  if (checked && !isClosedDefault) {
                    setIsDefault(false);
                  }
                }}
              />
              </FormField>
              
              {supportsDefault && (
                <div>
                  <FormField layout="inline" label={t('statusDialog.setDefault', 'Set as default status for new items')}>
                    <Checkbox
                    id="status-is-default"
                    checked={isDefault}
                    disabled={isClosed}
                    onChange={(e) => setIsDefault((e.target as HTMLInputElement).checked)}
                  />
                  </FormField>
                  {isClosed && (
                    <p className="text-xs text-gray-500 mt-help">
                      {t('statusDialog.defaultClosedHelp', 'A closed status cannot be the default for new items.')}
                    </p>
                  )}
                </div>
              )}
            </div>
          </div>
        </Form>
      </DialogContent>
    </Dialog>
  );
};
