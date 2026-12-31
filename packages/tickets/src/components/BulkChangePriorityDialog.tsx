'use client';

import { useEffect, useState } from 'react';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { PrioritySelect } from '@alga-psa/ui/components/tickets/PrioritySelect';
import type { SelectOption } from '@alga-psa/ui/components/CustomSelect';
import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import { useTranslation } from 'react-i18next';
import TicketNotificationSuppressionControl, {
  type TicketNotificationSuppressionValue,
} from './ticket/TicketNotificationSuppressionControl';
import { useDefaultNotificationSuppression } from '../lib/notificationSuppressionDefaults';

interface BulkChangePriorityDialogProps {
  isOpen: boolean;
  onClose: () => void;
  ticketCount: number;
  options: SelectOption[];
  failed: Array<{ ticketId: string; message: string; label?: string }>;
  isSubmitting: boolean;
  onConfirm: (priorityId: string, options?: TicketNotificationSuppressionValue) => Promise<void>;
  idPrefix?: string;
}

export default function BulkChangePriorityDialog({
  isOpen,
  onClose,
  ticketCount,
  options,
  failed,
  isSubmitting,
  onConfirm,
  idPrefix = 'ticket-bulk-priority',
}: BulkChangePriorityDialogProps) {
  const { t } = useTranslation(['features/tickets', 'common']);
  const [priorityId, setPriorityId] = useState<string>('');
  const defaultNotificationSuppression = useDefaultNotificationSuppression();
  const [notificationSuppression, setNotificationSuppression] = useState<TicketNotificationSuppressionValue>(defaultNotificationSuppression);

  useEffect(() => {
    if (isOpen) {
      setPriorityId('');
      setNotificationSuppression(defaultNotificationSuppression());
    }
  }, [isOpen, defaultNotificationSuppression]);

  const handleConfirm = async () => {
    if (!priorityId) return;
    const options = notificationSuppression.suppressContactNotifications ? notificationSuppression : undefined;
    await (options ? onConfirm(priorityId, options) : onConfirm(priorityId));
  };

  return (
    <Dialog
      isOpen={isOpen}
      onClose={onClose}
      id={`${idPrefix}-dialog`}
      title={t('bulk.priority.dialogTitle', 'Change priority for selected tickets')}
      width="small"
      footer={
        <FormActions
          id="bulk-change-priority"
          cancelId={`${idPrefix}-cancel`}
          saveId={`${idPrefix}-confirm`}
          mode="create"
          saveLabel={t('bulk.priority.confirm', {
            count: ticketCount,
            defaultValue: ticketCount === 1 ? 'Update {{count}} ticket' : 'Update {{count}} tickets',
          })}
          isSaving={isSubmitting}
          onCancel={onClose}
          form="bulk-change-priority-form"
        />
      }
    >
      <Form id="bulk-change-priority-form" onSubmit={() => void handleConfirm()}>
        {failed.length > 0 && (
          <Alert variant="destructive">
            <AlertDescription>
              <p className="font-medium">
                {t('bulk.priority.failedHeading', 'Priority could not be updated on the following tickets:')}
              </p>
              <ul className="mt-head space-y-fact">
                {failed.map((error) => (
                  <li key={error.ticketId}>
                    <span className="font-medium">{error.label ?? error.ticketId}</span>: {error.message}
                  </li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        )}
        <div className="text-sm text-gray-600">
          {t('bulk.priority.message', 'Set the priority for {{count}} selected ticket(s):', { count: ticketCount })}
        </div>
        <FormField
            label={t('fields.priority', 'Priority')}
            required
            error={!priorityId ? t('common:form.missing.selectPriority', { defaultValue: 'Select a priority.' }) : null}
          >
            <PrioritySelect
              id={`${idPrefix}-picker`}
              options={options}
              value={priorityId}
              onValueChange={setPriorityId}
              placeholder={t('bulk.priority.placeholder', 'Select a priority')}
              disabled={isSubmitting}
            />
          </FormField>
        <TicketNotificationSuppressionControl
            idPrefix={`${idPrefix}-notification-suppression`}
            value={notificationSuppression}
            onChange={setNotificationSuppression}
            disabled={isSubmitting}
          />
      </Form>
    </Dialog>
  );
}
