'use client';

import { useEffect, useState } from 'react';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Calendar } from '@alga-psa/ui/components/Calendar';
import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import { RadioGroup } from '@alga-psa/ui/components/RadioGroup';
import { useTranslation } from 'react-i18next';
import TicketNotificationSuppressionControl, {
  type TicketNotificationSuppressionValue,
} from './ticket/TicketNotificationSuppressionControl';
import { useDefaultNotificationSuppression } from '../lib/notificationSuppressionDefaults';

interface BulkSetDueDateDialogProps {
  isOpen: boolean;
  onClose: () => void;
  ticketCount: number;
  failed: Array<{ ticketId: string; message: string; label?: string }>;
  isSubmitting: boolean;
  onConfirm: (dueDateIso: string | null, options?: TicketNotificationSuppressionValue) => Promise<void>;
  idPrefix?: string;
}

export default function BulkSetDueDateDialog({
  isOpen,
  onClose,
  ticketCount,
  failed,
  isSubmitting,
  onConfirm,
  idPrefix = 'ticket-bulk-due-date',
}: BulkSetDueDateDialogProps) {
  const { t } = useTranslation(['features/tickets', 'common']);
  const [date, setDate] = useState<Date | undefined>(undefined);
  const [mode, setMode] = useState<'set' | 'clear'>('set');
  const defaultNotificationSuppression = useDefaultNotificationSuppression();
  const [notificationSuppression, setNotificationSuppression] = useState<TicketNotificationSuppressionValue>(defaultNotificationSuppression);

  useEffect(() => {
    if (isOpen) {
      setDate(undefined);
      setMode('set');
      setNotificationSuppression(defaultNotificationSuppression());
    }
  }, [isOpen, defaultNotificationSuppression]);

  const handleConfirm = async () => {
    const options = notificationSuppression.suppressContactNotifications ? notificationSuppression : undefined;
    if (mode === 'clear') {
      await (options ? onConfirm(null, options) : onConfirm(null));
      return;
    }
    if (!date) return;
    const dueDateIso = date.toISOString();
    await (options ? onConfirm(dueDateIso, options) : onConfirm(dueDateIso));
  };

  return (
    <Dialog
      isOpen={isOpen}
      onClose={onClose}
      id={`${idPrefix}-dialog`}
      title={t('bulk.dueDate.dialogTitle', 'Set due date for selected tickets')}
      width="small"
      footer={
        <FormActions
          id="bulk-set-due-date"
          cancelId={`${idPrefix}-cancel`}
          saveId={`${idPrefix}-confirm`}
          mode="create"
          saveLabel={t('bulk.dueDate.confirm', {
            count: ticketCount,
            defaultValue: ticketCount === 1 ? 'Update {{count}} ticket' : 'Update {{count}} tickets',
          })}
          isSaving={isSubmitting}
          onCancel={onClose}
          form="bulk-set-due-date-form"
        />
      }
    >
      <Form id="bulk-set-due-date-form" onSubmit={() => void handleConfirm()}>
        {failed.length > 0 && (
          <Alert variant="destructive">
            <AlertDescription>
              <p className="font-medium">
                {t('bulk.dueDate.failedHeading', 'Due date could not be updated on the following tickets:')}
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
          {t('bulk.dueDate.message', 'Set or clear the due date on {{count}} selected ticket(s).', { count: ticketCount })}
        </div>
        <RadioGroup
          id={`${idPrefix}-mode`}
          name={`${idPrefix}-mode`}
          orientation="horizontal"
          options={[
            { value: 'set', label: t('bulk.dueDate.modeSet', 'Set to') },
            { value: 'clear', label: t('bulk.dueDate.modeClear', 'Clear due date') },
          ]}
          value={mode}
          onChange={(value) => setMode(value === 'clear' ? 'clear' : 'set')}
          disabled={isSubmitting}
        />
        {mode === 'set' && (
          <FormField
            label={t('fields.dueDate', 'Due date')}
            required
            error={!date ? t('common:form.missing.selectDate', { defaultValue: 'Select a date.' }) : null}
          >
            <div className="flex justify-center">
              <Calendar
                mode="single"
                selected={date}
                onSelect={(next) => setDate(next)}
                onClear={() => setDate(undefined)}
              />
            </div>
          </FormField>
        )}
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
